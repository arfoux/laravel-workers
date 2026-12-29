// tools/tests/model-dump-relations.test.mjs - relation metadata for untyped
// relation methods.
//
// The dump recognised a relation only when the method declared a Relation
// return type (`public function posts(): HasMany`). An untyped relation
// (`public function posts() { return $this->hasMany(Post::class); }`) was
// omitted, so route-model binding/scopeBindings and compiled relation reads
// had no shape to load. The fallback probes only a zero-argument method whose
// own source has a direct relation-factory return: comments, strings and
// arbitrary helpers are not executed.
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

test('model-dump: untyped relation methods are discovered without probing helpers', { skip }, () => {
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
        public function __construct($related, $foreignKey, $ownerKey = 'id', $localKey = 'id') {
            $this->related = $related;
            $this->foreignKey = $foreignKey;
            $this->ownerKey = $ownerKey;
            $this->localKey = $localKey;
        }
        public function getRelated() { return $this->related; }
        public function getForeignKeyName() { return $this->foreignKey; }
        public function getOwnerKeyName() { return $this->ownerKey; }
        public function getLocalKeyName() { return $this->localKey; }
    }
    class HasMany extends Relation {}
    class HasOne extends Relation {}
    class BelongsTo extends Relation {}
    class MorphTo extends BelongsTo {}
    class FakeQuery {
        public $wheres;
        public $orders;
        public $limit = null;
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
    }
    class FilteredHasMany extends HasMany {
        protected $builder;
        public function __construct($related, $foreignKey, $ownerKey, $localKey, $builder) {
            parent::__construct($related, $foreignKey, $ownerKey, $localKey);
            $this->builder = $builder;
        }
        public function getQuery() { return $this->builder; }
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
    class Post extends \Illuminate\Database\Eloquent\Model {}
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
            static::$probed[] = 'posts';
            return $this->hasMany(Post::class);
        }
        public function team() {
            static::$probed[] = 'team';
            return $this->belongsTo(Team::class, 'team_id');
        }
        public function typedComments(): \Illuminate\Database\Eloquent\Relations\HasMany {
            static::$probed[] = 'typedComments';
            return $this->hasMany(Post::class);
        }
        public function profile(): \Illuminate\Database\Eloquent\Relations\HasOne {
            static::$probed[] = 'profile';
            return $this->hasOne(Profile::class, 'user_id');
        }
        public function avatar() {
            static::$probed[] = 'avatar';
            return $this->hasOne(Profile::class);
        }
        private function baseWheres(): array {
            return [
                ['type' => 'Basic', 'column' => 'posts.user_id', 'operator' => '=', 'value' => 7, 'boolean' => 'and'],
                ['type' => 'NotNull', 'column' => 'posts.user_id', 'boolean' => 'and'],
            ];
        }
        public function filteredPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            static::$probed[] = 'filteredPosts';
            $wheres = array_merge($this->baseWheres(), [
                ['type' => 'Basic', 'column' => 'published', 'operator' => '=', 'value' => 1, 'boolean' => 'and'],
                ['type' => 'Null', 'column' => 'archived_at', 'boolean' => 'and'],
                ['type' => 'In', 'column' => 'id', 'values' => [1, 2], 'boolean' => 'and'],
                [
                    'type' => 'Nested',
                    'boolean' => 'and',
                    'query' => new \Illuminate\Database\Eloquent\Relations\FakeQuery([
                        ['type' => 'Basic', 'column' => 'title', 'operator' => 'like', 'value' => 'a%', 'boolean' => 'and'],
                        ['type' => 'Basic', 'column' => 'body', 'operator' => '!=', 'value' => 'x', 'boolean' => 'or'],
                    ]),
                ],
            ]);
            $orders = [
                ['column' => 'title', 'direction' => 'asc'],
                ['column' => 'id', 'direction' => 'desc'],
            ];
            return new \Illuminate\Database\Eloquent\Relations\FilteredHasMany(
                new Post(),
                'user_id',
                'id',
                'id',
                new \Illuminate\Database\Eloquent\Relations\FakeBuilder(
                    new \Illuminate\Database\Eloquent\Relations\FakeQuery($wheres, $orders)
                )
            );
        }
        public function rawPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            static::$probed[] = 'rawPosts';
            $wheres = array_merge($this->baseWheres(), [
                ['type' => 'raw', 'sql' => 'published = ?', 'boolean' => 'and'],
            ]);
            return new \Illuminate\Database\Eloquent\Relations\FilteredHasMany(
                new Post(),
                'user_id',
                'id',
                'id',
                new \Illuminate\Database\Eloquent\Relations\FakeBuilder(
                    new \Illuminate\Database\Eloquent\Relations\FakeQuery($wheres)
                )
            );
        }
        public function limitedPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            static::$probed[] = 'limitedPosts';
            return new \Illuminate\Database\Eloquent\Relations\FilteredHasMany(
                new Post(),
                'user_id',
                'id',
                'id',
                new \Illuminate\Database\Eloquent\Relations\FakeBuilder(
                    new \Illuminate\Database\Eloquent\Relations\FakeQuery($this->baseWheres(), null, 5)
                )
            );
        }
        public function jsonPosts(): \Illuminate\Database\Eloquent\Relations\HasMany {
            static::$probed[] = 'jsonPosts';
            $wheres = array_merge($this->baseWheres(), [
                ['type' => 'Basic', 'column' => 'data->field', 'operator' => '=', 'value' => 'x', 'boolean' => 'and'],
            ]);
            return new \Illuminate\Database\Eloquent\Relations\FilteredHasMany(
                new Post(),
                'user_id',
                'id',
                'id',
                new \Illuminate\Database\Eloquent\Relations\FakeBuilder(
                    new \Illuminate\Database\Eloquent\Relations\FakeQuery($wheres)
                )
            );
        }
        public function imageable(): \Illuminate\Database\Eloquent\Relations\MorphTo {
            static::$probed[] = 'imageable';
            return new \Illuminate\Database\Eloquent\Relations\MorphTo(Post::class, 'imageable_id');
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
        protected function hasMany($related) {
            return new \Illuminate\Database\Eloquent\Relations\HasMany(new $related, 'user_id');
        }
        protected function hasOne($related, $foreignKey = null) {
            return new \Illuminate\Database\Eloquent\Relations\HasOne(new $related, $foreignKey ?? 'user_id');
        }
        protected function belongsTo($related, $foreignKey) {
            return new \Illuminate\Database\Eloquent\Relations\BelongsTo(new $related, $foreignKey);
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
      " $e['probed'] = $cls::$probed;" +
      ' echo json_encode($e);';
    const run = spawnSync(PHP, ['-r', code], {
      env: { ...process.env, LW_MODEL_DUMP: dumpPath, LW_MODELS_FILE: modelsFile },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const entry = JSON.parse(run.stdout);
    assert.equal(entry.model, true, JSON.stringify(entry));
    assert.equal(entry.error, null);
    assert.deepEqual(
      [...entry.probed].sort(),
      [
        'avatar',
        'filteredPosts',
        'imageable',
        'jsonPosts',
        'limitedPosts',
        'posts',
        'profile',
        'rawPosts',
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
    assert.equal(byName.rawPosts, undefined);
    assert.ok(entry.notCompiled.includes('rawPosts'));
    assert.equal(byName.limitedPosts, undefined);
    assert.ok(entry.notCompiled.includes('limitedPosts'));
    assert.equal(byName.jsonPosts, undefined);
    assert.ok(entry.notCompiled.includes('jsonPosts'));
    for (const skipped of ['helper', 'commentedOut', 'stringOnly', 'assigned', 'requiresArg']) {
      assert.equal(byName[skipped], undefined, skipped + ' must not be probed');
      assert.ok(entry.notCompiled.includes(skipped), skipped + ' must stay in notCompiled');
    }
    // MorphTo extends BelongsTo but is polymorphic: it must not be loaded as a
    // belongsTo relation, and a read stays a build-time refusal.
    assert.equal(byName.imageable, undefined);
    assert.ok(entry.notCompiled.includes('imageable'));
    assert.deepEqual(
      [...entry.unsupportedRelations].sort(),
      ['imageable', 'jsonPosts', 'limitedPosts', 'rawPosts']
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
