// compiler/tests/relation-property.test.mjs — a relation read as a PROPERTY.
//
// Laravel: `$post->comments` goes through Model::getRelationValue(), which
// answers the cached relation and otherwise runs the relation's query
// (Model.php:425-435). `$comment->post` is the inverse. The compiled rung used
// to refuse the read (LW003, "the compiled rung has no relations") - safe, but
// a parity gap. Now the read compiles to the awaited runtime load and the
// kernel answers the same shape Eloquent does:
//
//   hasMany   -> an Eloquent Collection (HasMany::getResults(), :433-440)
//   belongsTo -> one model (or null)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitController } from '../src/controller.mjs';
import { buildRt } from '../runtime/rt-from-context.mjs';

const RELATIONS = {
  Post: [{ name: 'comments', type: 'hasMany', related: 'App\\Models\\Comment', foreignKey: 'post_id' }],
  Comment: [{ name: 'post', type: 'belongsTo', related: 'App\\Models\\Post', foreignKey: 'post_id' }],
};

function meta(models) {
  return {
    params: [],
    classes: [],
    constants: [],
    views: [],
    models,
    storage: { defaultDisk: 'local', disks: ['local'] },
  };
}

function source(body) {
  return `<?php
namespace App\\Http\\Controllers;
class C
{
    public function demo()
    {
        ${body}
    }
}
`;
}

test('relation-property: a hasMany read compiles to the awaited load and is a Collection', () => {
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        $comments = $post->comments;
        return $comments->count();`),
    'demo',
    meta([{ alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post }])
  );
  assert.deepEqual(res.errors, []);
  assert.match(res.code, /await rt\.modelRelation\(v_post, "comments"\)/);
  // The Collection surface is reachable: `count()` is a plain call (the kernel
  // Collection has it), not a refusal.
  assert.match(res.code, /v_comments\.count\(\)/);
});

test('relation-property: a belongsTo read compiles and stays a single model', () => {
  const res = emitController(
    source(`$comment = \\App\\Models\\Comment::find(1);
        $post = $comment->post;
        return $post->title;`),
    'demo',
    meta([
      { alias: 'Comment', fqcn: 'App\\Models\\Comment', notCompiled: ['post'], relations: RELATIONS.Comment },
    ])
  );
  assert.deepEqual(res.errors, []);
  assert.match(res.code, /await rt\.modelRelation\(v_comment, "post"\)/);
  assert.match(res.code, /rt\.prop\(v_post, "title"\)/);
});

test('relation-property: an INLINE chain awaits the load before the call', async () => {
  // `$post->comments->count()` used to compile to
  //   `await rt.modelRelation(v_post, "comments").count()`
  // which awaits the CALL on the un-awaited promise: `.count` is undefined, so
  // the route threw "count is not a function" - a 500 where Laravel answers 2.
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        return $post->comments->count();`),
    'demo',
    meta([{ alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post }])
  );
  assert.deepEqual(res.errors, []);
  assert.match(res.code, /\(await rt\.modelRelation\(v_post, "comments"\)\)\.count\(\)/);

  // The emitted expression, run against the kernel's own Collection.
  const expr = res.code.match(/return (\(await rt\.modelRelation[^;]+);/)[1];
  const { Model } = await import('../../kernel/model.mjs');
  const { Collection } = await import('../../kernel/collections.mjs');
  const rt = buildRt({}, { http: {}, db: {} });
  const post = new Model({ id: 1 });
  post.related = async () => new Collection([new Model({ id: 1 }), new Model({ id: 2 })]);
  const run = new Function('rt', 'v_post', 'return (async () => ' + expr + ')();');
  assert.equal(await run(rt, post), 2);
});

test('relation-property: an inline chain refuses a method the kernel lacks', () => {
  // `lazy()` is not on the kernel Collection, so the compiled chain would
  // throw at request time. The build stops instead (the inline chain used to
  // skip the allowlist entirely).
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        return $post->comments->lazy();`),
    'demo',
    meta([{ alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post }])
  );
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'LW003');
  assert.match(res.errors[0].message, /lazy/);
});

test('relation-property: a method the dump does NOT declare still fails loud', () => {
  // The dump knows the model declares `comments` but the build has no relation
  // entry for it (an unsupported shape): the compiled read would answer null -
  // a silently wrong answer - so the build stops instead.
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        return $post->comments;`),
    'demo',
    meta([{ alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: [] }])
  );
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'LW003');
  assert.match(res.errors[0].message, /comments/);
});
test('relation-query: a hasMany create compiles to the awaited relation insert', () => {
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        $data = ['body' => 'hi'];
        $comment = $post->comments()->create($data);
        return $comment;`),
    'demo',
    meta([
      { alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post },
      { alias: 'Comment', fqcn: 'App\\Models\\Comment', notCompiled: [], relations: [] },
    ])
  );
  assert.deepEqual(res.errors, []);
  assert.match(res.code, /await rt\.relationQuery\(v_post, "comments"\)\.create\(v_data\)/);
});

test('relation-query: $request->user()->posts()->create() uses the auth provider relation', () => {
  const src = `<?php
namespace App\\Http\\Controllers;
use Illuminate\\Http\\Request;
class C
{
    public function store(Request $request)
    {
        $data = ['title' => 'x'];
        return $request->user()->posts()->create($data);
    }
}
`;
  const res = emitController(src, 'store', {
    ...meta([
      {
        alias: 'User',
        fqcn: 'App\\Models\\User',
        notCompiled: [],
        relations: [{ name: 'posts', type: 'hasMany', related: 'App\\Models\\Post', foreignKey: 'user_id' }],
      },
      { alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: [], relations: [] },
    ]),
    authUser: 'App\\Models\\User',
  });
  assert.deepEqual(res.errors, []);
  assert.match(res.code, /await rt\.relationQuery\(\(await v_request\.user\(\)\), "posts"\)\.create\(v_data\)/);
});

test('relation-query: hasMany create sets the foreign key and saves through the related model', async () => {
  const { Model } = await import('../../kernel/model.mjs');
  const saved = [];
  let constraints = [];
  class Post extends Model {}
  Post.relations = {};
  class Comment extends Model {
    static query() {
      return {
        where(...args) {
          constraints.push(args);
          return this;
        },
        async get() {
          return [];
        },
        async first() {
          return null;
        },
      };
    }
    async save(db) {
      saved.push({ attrs: { ...this.attributes }, db });
      return true;
    }
  }
  Comment.fillable = ['body'];
  Post.relations = {
    comments: { type: 'hasMany', model: Comment, foreignKey: 'post_id', localKey: 'id' },
  };
  const post = new Post({ id: 5 });
  const db = { marker: 'db' };
  const rt = buildRt({}, { strict: false, db });
  const builder = rt.relationQuery(post, 'comments');
  assert.deepEqual(constraints, [['post_id', 5]]);
  const created = await builder.create({ body: 'hi' });
  assert.deepEqual(created.attributes, { body: 'hi', post_id: 5 });
  assert.deepEqual(saved, [{ attrs: { body: 'hi', post_id: 5 }, db }]);
});
