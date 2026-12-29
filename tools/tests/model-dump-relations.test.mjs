// tools/tests/model-dump-relations.test.mjs - relation metadata and the
// build-time relation source allowlist.
//
// Typed and untyped relation methods are recognized from the method SOURCE:
// only a direct `return $this-><factory>(...)-><query chain>;` (or a local
// variable assigned from that factory and returned through literal chains)
// whose factory args and query args are literals, and whose local scopes are
// themselves literal chains, is executed at build time. A dynamic filter
// (auth()->check(), ternary, cast, now(), request(), whereRaw, limit,
// withDefault, groupLimit) is refused instead of baking the build-time value
// into the query metadata.
//
// No Laravel app is needed: define('LW_METADATA_LIB') skips the CLI boot, and
// minimal Eloquent/Relation stubs provide the reflection surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PHP = process.env.PHP_BIN || 'php';
const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dumpPath = join(pkgDir, 'tools', 'model-dump.php');
const phpOk = spawnSync(PHP, ['-r', 'echo PHP_VERSION;'], { stdio: 'ignore' }).status === 0;
const skip = phpOk ? false : `no PHP interpreter (${PHP})`;

test('model-dump: relation chains are allowlisted from source before probing', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-model-relations-'));
  try {
    const modelsFile = join(dir, 'Models.php');
    writeFileSync(
      modelsFile,
      String.raw`<?php
namespace {
    function class_uses_recursive($class) {
        $traits = [];
        $current = $class;
        while ($current) {
            $traits = array_merge($traits, class_uses($current) ?: []);
            $current = get_parent_class($current);
        }
        return array_values(array_unique($traits));
    }
}
namespace Illuminate\Database\Eloquent {
    class Model {
        public static function getEventDispatcher() { return null; }
        public function getCasts() { return []; }
        public function getTable() { return 'users'; }
        public function getKeyName() { return 'id'; }
        public function getRouteKeyName() { return 'id'; }
        public function getFillable() { return []; }
        public function getGuarded() { return ['*']; }
        public function usesTimestamps() { return true; }
        public function getHidden() { return []; }
        public function getVisible() { return []; }
        public function getAppends() { return []; }
        public function getGlobalScopes() { return []; }
        public function dispatchesEvents() { return []; }
    }
}
namespace Illuminate\Database\Eloquent\Relations {
    class Relation {
        protected $related;
        protected $foreignKey;
        protected $ownerKey;
        protected $localKey;
        protected $builder;
        protected $withDefault = null;
        public function __construct($related, $foreignKey, $ownerKey = 'id', $localKey = 'id') {
            $this->related = $related;
            $this->foreignKey = $foreignKey;
            $this->ownerKey = $ownerKey;
            $this->localKey = $localKey;
            $wheres = [
                ['type' => 'Basic', 'column' => $foreignKey, 'operator' => '=', 'value' => 7, 'boolean' => 'and'],
            ];
            if (!($this instanceof BelongsTo)) {
                $wheres[] = ['type' => 'NotNull', 'column' => $foreignKey, 'boolean' => 'and'];
            }
            $this->builder = new FakeBuilder(new FakeQuery($wheres));
        }
        public function getRelated() { return $this->related; }
        public function getForeignKeyName() { return $this->foreignKey; }
        public function getOwnerKeyName() { return $this->ownerKey; }
        public function getLocalKeyName() { return $this->localKey; }
        public function getQuery() { return $this->builder; }
        public function withDefault($callback = true) {
            $this->withDefault = $callback;
            return $this;
        }
        public function __call($name, $arguments) {
            if (method_exists($this->builder, $name)) {
                $result = $this->builder->$name(...$arguments);
                return $result === $this->builder ? $this : $result;
            }
            throw new \BadMethodCallException($name);
        }
    }
    class HasMany extends Relation {}
    class HasOne extends Relation {}
    class BelongsTo extends Relation {}
    class MorphTo extends BelongsTo {}
    class FakeQuery {
        public $wheres;
        public $orders;
        public $columns = null;
        public $joins = null;
        public $groups = null;
        public $havings = null;
        public $unions = null;
        public $unionOrders = null;
        public $distinct = false;
        public $limit = null;
        public $offset = null;
        public $unionLimit = null;
        public $unionOffset = null;
        public $groupLimit = null;
        public $lock = null;
        public $aggregate = null;
        public $from = null;
        public function __construct($wheres, $orders = null, $limit = null) {
            $this->wheres = $wheres;
            $this->orders = $orders;
            $this->limit = $limit;
        }
    }
    class FakeBuilder {
        protected $query;
        public function __construct($query) { $this->query = $query; }
        public function getQuery() { return $this->query; }
        public function removedScopes() { return []; }
        public function getEagerLoads() { return []; }
        private function addWhere($column, $operator, $value, $boolean) {
            if ($column instanceof \Closure) {
                $nested = new FakeBuilder(new FakeQuery([]));
                $column($nested);
                $this->query->wheres[] = [
                    'type' => 'Nested',
                    'boolean' => $boolean,
                    'query' => $nested->getQuery(),
                ];
                return $this;
            }
            $this->query->wheres[] = [
                'type' => 'Basic',
                'column' => $column,
                'operator' => $operator,
                'value' => $value,
                'boolean' => $boolean,
            ];
            return $this;
        }
        public function where($column, $operator = null, $value = null, $boolean = 'and') {
            $n = func_num_args();
            if ($n === 1) {
                return $this->addWhere($column, '=', null, $boolean);
            }
            if ($n === 2) {
                return $this->addWhere($column, '=', $operator, $boolean);
            }
            return $this->addWhere($column, $operator, $value, $boolean);
        }
        public function orWhere($column, $operator = null, $value = null) {
            $n = func_num_args();
            if ($n === 1) {
                return $this->addWhere($column, '=', null, 'or');
            }
            if ($n === 2) {
                return $this->addWhere($column, '=', $operator, 'or');
            }
            return $this->addWhere($column, $operator, $value, 'or');
        }
        public function whereNull($column, $boolean = 'and') {
            $this->query->wheres[] = ['type' => 'Null', 'column' => $column, 'boolean' => $boolean];
            return $this;
        }
        public function orWhereNull($column) {
            return $this->whereNull($column, 'or');
        }
        public function whereNotNull($column, $boolean = 'and') {
            $this->query->wheres[] = ['type' => 'NotNull', 'column' => $column, 'boolean' => $boolean];
            return $this;
        }
        public function orWhereNotNull($column) {
            return $this->whereNotNull($column, 'or');
        }
        public function whereIn($column, $values, $boolean = 'and', $not = false) {
            $this->query->wheres[] = [
                'type' => $not ? 'NotIn' : 'In',
                'column' => $column,
                'values' => $values,
                'boolean' => $boolean,
            ];
            return $this;
        }
        public function orWhereIn($column, $values) {
            return $this->whereIn($column, $values, 'or');
        }
        public function whereNotIn($column, $values, $boolean = 'and') {
            return $this->whereIn($column, $values, $boolean, true);
        }
        public function orWhereNotIn($column, $values) {
            return $this->whereIn($column, $values, 'or', true);
        }
        public function orderBy($column, $direction = 'asc') {
            $this->query->orders[] = ['column' => $column, 'direction' => strtolower($direction)];
            return $this;
        }
        public function orderByDesc($column) {
            return $this->orderBy($column, 'desc');
        }
        public function latest($column = null) {
            return $this->orderBy($column ?? 'created_at', 'desc');
        }
        public function oldest($column = null) {
            return $this->orderBy($column ?? 'created_at', 'asc');
        }
        public function published() {
            return $this->where('published', 1);
        }
        public function minViews($min) {
            return $this->where('views', '>=', $min);
        }
    }
    class FilteredHasMany extends HasMany {
        public function __construct($builder) {
            parent::__construct(new \LwTest\Post(), 'user_id');
            $this->builder = $builder;
        }
    }
}
namespace Illuminate\Database\Eloquent\Casts { class Attribute {} }
namespace Illuminate\Database\Eloquent { trait SoftDeletes {} class SoftDeletingScope {} }
namespace Illuminate\Support {
    class Str {
        public static function snake($value) {
            return strtolower(preg_replace('/[A-Z]/', '_$0', $value));
        }
    }
}
namespace LwTest {
    enum FakeStatus: string {
        case Published = 'published';
    }
    class Post extends \Illuminate\Database\Eloquent\Model {
        public function getTable() { return 'posts'; }
        public function scopePublished($query) {
            $query->where('published', 1);
        }
        public function scopeMinViews($query, $min = 10) {
            $query->where('views', '>=', $min);
        }
        public function scopeBadDynamic($query) {
            $query->where('published', auth()->check());
        }
    }
    class Profile extends \Illuminate\Database\Eloquent\Model {}
    class Team extends \Illuminate\Database\Eloquent\Model {}
    class User extends \Illuminate\Database\Eloquent\Model {
        public static $probed = [];
        public function getVisible() { return ['id', 'name']; }
        public function getCasts() {
            return [
                'status' => FakeStatus::class,
                'payload' => 'encrypted',
                'when' => 'datetime',
                'meta' => 'json',
            ];
        }
        public function posts() {
            return $this->hasMany(Post::class);
        }
        public function team() {
            return $this->belongsTo(Team::class, 'team_id');
        }
        public function typedComments(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class);
        }
        public function profile(): \Illuminate\Database\Eloquent\Relations\HasOne {
            return $this->hasOne(Profile::class, 'user_id');
        }
        public function avatar() {
            return $this->hasOne(Profile::class);
        }
        public function filteredPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')
                ->where('published', 1)
                ->whereNull('archived_at')
                ->whereIn('id', [1, 2])
                ->where(function ($q) {
                    $q->where('title', 'like', 'a%')->orWhere('body', '!=', 'x');
                })
                ->orderBy('title')
                ->orderByDesc('id');
        }
        public function scopedPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->published();
        }
        public function minViewsPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->minViews(5);
        }
        public function dynamicWhenPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class)
                ->when(auth()->check(), function ($q) {
                    $q->where('published', 1);
                });
        }
        public function dynamicTernaryPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class)
                ->where('published', auth()->check() ? 1 : 0);
        }
        public function dynamicCastPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class)
                ->where('published', (int) $this->active);
        }
        public function dynamicNowPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class)
                ->where('archived_at', '>', now()->toDateTimeString());
        }
        public function dynamicRequestPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class)
                ->where('published', request()->boolean('semua') ? 0 : 1);
        }
        public function assignedPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            $query = $this->hasMany(Post::class, 'user_id');
            $query->where('published', 1);
            return $query;
        }
        public function badAssignedPosts() {
            $query = $this->hasMany(Post::class, 'user_id');
            $query->where('published', auth()->check());
            return $query;
        }
        public function dynamicScopeArgPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->minViews(auth()->check());
        }
        public function badScopePosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->badDynamic();
        }
        public function rawPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->whereRaw('published = ?', [1]);
        }
        public function limitedPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->limit(1);
        }
        public function groupLimitPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->groupLimit(1, 'id');
        }
        public function defaultTeam(): \Illuminate\Database\Eloquent\Relations\BelongsTo {
            return $this->belongsTo(Team::class, 'team_id')
                ->withDefault(['name' => 'Fallback']);
        }
        public function jsonPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            return $this->hasMany(Post::class, 'user_id')->where('data->field', 'x');
        }
        public function imageable(): \Illuminate\Database\Eloquent\Relations\MorphTo {
            return $this->morphTo();
        }
        public function helper() {
            static::$probed[] = 'helper';
            return 'not a relation';
        }
        public function commentedOut() {
            // return $this->hasMany(Post::class);
            static::$probed[] = 'commentedOut';
            return null;
        }
        public function stringOnly() {
            static::$probed[] = 'stringOnly';
            $text = 'return $this->hasMany(Post::class);';
            return null;
        }
        public function assigned() {
            static::$probed[] = 'assigned';
            $relation = $this->hasMany(Post::class);
            return null;
        }
        public function requiresArg($name) {
            static::$probed[] = 'requiresArg';
            return $this->hasMany(Post::class);
        }
        protected function hasMany($related, $foreignKey = null) {
            $bt = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 2);
            static::$probed[] = $bt[1]['function'] ?? 'hasMany';
            return new \Illuminate\Database\Eloquent\Relations\HasMany(new $related, $foreignKey ?? 'user_id');
        }
        protected function hasOne($related, $foreignKey = null) {
            $bt = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 2);
            static::$probed[] = $bt[1]['function'] ?? 'hasOne';
            return new \Illuminate\Database\Eloquent\Relations\HasOne(new $related, $foreignKey ?? 'user_id');
        }
        protected function belongsTo($related, $foreignKey = null) {
            $bt = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 2);
            static::$probed[] = $bt[1]['function'] ?? 'belongsTo';
            return new \Illuminate\Database\Eloquent\Relations\BelongsTo(new $related, $foreignKey ?? 'team_id');
        }
        protected function morphTo($name = null) {
            $bt = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 2);
            static::$probed[] = $bt[1]['function'] ?? 'morphTo';
            return new \Illuminate\Database\Eloquent\Relations\MorphTo(new Post(), 'imageable_id');
        }
    }
}
`,
      'utf8'
    );

    const code =
      "define('LW_METADATA_LIB', true);" +
      " require getenv('LW_MODEL_DUMP');" +
      " require getenv('LW_MODELS_FILE');" +
      " $cls = 'LwTest\\\\User';" +
      ' $e = lw_dump_model_entry($cls);' +
      ' $probed = $cls::$probed;' +
      " $user = new $cls();" +
      " $defaultRel = $user->team();" +
      " $defaultRel->withDefault(['name' => 'Fallback']);" +
      " $e['guards']['withDefaultNull'] = lw_relation_query_metadata($defaultRel, 'belongsTo') === null;" +
      " $qb = new \\Illuminate\\Database\\Eloquent\\Relations\\FakeQuery([" +
      " ['type' => 'Basic', 'column' => 'user_id', 'operator' => '=', 'value' => 7, 'boolean' => 'and']," +
      " ['type' => 'NotNull', 'column' => 'user_id', 'boolean' => 'and']," +
      ' ]);' +
      " $qb->groupLimit = ['value' => 1, 'column' => 'id'];" +
      " $builder = new \\Illuminate\\Database\\Eloquent\\Relations\\FakeBuilder($qb);" +
      " $groupRel = new \\Illuminate\\Database\\Eloquent\\Relations\\FilteredHasMany($builder);" +
      " $e['guards']['groupLimitNull'] = lw_relation_query_metadata($groupRel, 'hasMany') === null;" +
      " $e['probed'] = $probed;" +
      ' echo json_encode($e);';
    const run = spawnSync(PHP, ['-r', code], {
      env: { ...process.env, LW_MODEL_DUMP: dumpPath, LW_MODELS_FILE: modelsFile },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const entry = JSON.parse(run.stdout);
    assert.equal(entry.model, true, JSON.stringify(entry));
    assert.equal(entry.error, null);
    assert.deepEqual(entry.guards, { withDefaultNull: true, groupLimitNull: true });
    assert.deepEqual(
      [...entry.probed].sort(),
      [
        'assignedPosts',
        'avatar',
        'filteredPosts',
        'imageable',
        'jsonPosts',
        'minViewsPosts',
        'posts',
        'profile',
        'scopedPosts',
        'team',
        'typedComments',
      ]
    );
    assert.deepEqual(entry.visible, ['id', 'name']);
    assert.deepEqual(entry.unsupportedCasts, [
      { column: 'status', cast: 'LwTest\\FakeStatus' },
      { column: 'payload', cast: 'encrypted' },
    ]);

    const byName = Object.fromEntries(entry.relations.map((r) => [r.name, r]));
    assert.deepEqual(byName.posts, {
      name: 'posts',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
    });
    assert.deepEqual(byName.team, {
      name: 'team',
      type: 'belongsTo',
      related: 'LwTest\\Team',
      foreignKey: 'team_id',
      ownerKey: 'id',
    });
    assert.deepEqual(byName.typedComments, {
      name: 'typedComments',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
    });
    assert.deepEqual(byName.profile, {
      name: 'profile',
      type: 'hasOne',
      related: 'LwTest\\Profile',
      foreignKey: 'user_id',
      localKey: 'id',
    });
    assert.deepEqual(byName.avatar, {
      name: 'avatar',
      type: 'hasOne',
      related: 'LwTest\\Profile',
      foreignKey: 'user_id',
      localKey: 'id',
    });
    assert.deepEqual(byName.filteredPosts, {
      name: 'filteredPosts',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'published', operator: '=', value: 1, boolean: 'and' },
        { type: 'Null', column: 'archived_at', boolean: 'and' },
        { type: 'In', column: 'id', values: [1, 2], boolean: 'and' },
        {
          type: 'Nested',
          boolean: 'and',
          wheres: [
            { type: 'Basic', column: 'title', operator: 'LIKE', value: 'a%', boolean: 'and' },
            { type: 'Basic', column: 'body', operator: '!=', value: 'x', boolean: 'or' },
          ],
        },
      ],
      orders: [
        { column: 'title', direction: 'asc' },
        { column: 'id', direction: 'desc' },
      ],
    });
    assert.deepEqual(byName.assignedPosts, {
      name: 'assignedPosts',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'published', operator: '=', value: 1, boolean: 'and' },
      ],
    });
    assert.deepEqual(byName.scopedPosts, {
      name: 'scopedPosts',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'published', operator: '=', value: 1, boolean: 'and' },
      ],
    });
    assert.deepEqual(byName.minViewsPosts, {
      name: 'minViewsPosts',
      type: 'hasMany',
      related: 'LwTest\\Post',
      foreignKey: 'user_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'views', operator: '>=', value: 5, boolean: 'and' },
      ],
    });
    const refused = [
      'badAssignedPosts',
      'badScopePosts',
      'defaultTeam',
      'dynamicCastPosts',
      'dynamicNowPosts',
      'dynamicRequestPosts',
      'dynamicScopeArgPosts',
      'dynamicTernaryPosts',
      'dynamicWhenPosts',
      'groupLimitPosts',
      'imageable',
      'jsonPosts',
      'limitedPosts',
      'rawPosts',
    ];
    for (const name of refused) {
      assert.equal(byName[name], undefined, name + ' must not become relation metadata');
      assert.ok(entry.notCompiled.includes(name), name + ' must stay in notCompiled');
    }
    for (const skipped of ['helper', 'commentedOut', 'stringOnly', 'assigned', 'requiresArg']) {
      assert.equal(byName[skipped], undefined, skipped + ' must not be probed');
      assert.ok(entry.notCompiled.includes(skipped), skipped + ' must stay in notCompiled');
    }
    assert.deepEqual([...entry.unsupportedRelations].sort(), refused.slice().sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
