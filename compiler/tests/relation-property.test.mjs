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
  User: [{ name: 'profile', type: 'hasOne', related: 'App\\Models\\Profile', foreignKey: 'user_id' }],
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

function requestSource(body) {
  return `<?php
namespace App\\Http\\Controllers;
use Illuminate\\Http\\Request;
class C
{
    public function demo(Request $request)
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

test('relation-property: a hasOne read compiles and stays a single model', () => {
  const metaUser = [
    { alias: 'User', fqcn: 'App\\Models\\User', notCompiled: ['profile'], relations: RELATIONS.User },
    { alias: 'Profile', fqcn: 'App\\Models\\Profile', notCompiled: [], relations: [] },
  ];
  const assigned = emitController(
    source(`$user = \\App\\Models\\User::find(1);
        $profile = $user->profile;
        return $profile->bio;`),
    'demo',
    meta(metaUser)
  );
  assert.deepEqual(assigned.errors, []);
  assert.match(assigned.code, /await rt\.modelRelation\(v_user, "profile"\)/);
  assert.match(assigned.code, /rt\.prop\(v_profile, "bio"\)/);

  // The inline form types the related model, so a Model method is allowed
  // (not refused as a Collection method).
  const inline = emitController(
    source(`$user = \\App\\Models\\User::find(1);
        return $user->profile->toArray();`),
    'demo',
    meta(metaUser)
  );
  assert.deepEqual(inline.errors, []);
  assert.match(inline.code, /\(await rt\.modelRelation\(v_user, "profile"\)\)\.toArray\(\)/);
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
        whereNotNull() {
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

const USER_MODELS = [
  {
    alias: 'User',
    fqcn: 'App\\Models\\User',
    notCompiled: ['posts'],
    relations: [{ name: 'posts', type: 'hasMany', related: 'App\\Models\\Post', foreignKey: 'user_id' }],
  },
  { alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: [], relations: [] },
];

test('relation-property: a relation read on a static model chain compiles inline', () => {
  const res = emitController(
    source(`return \\App\\Models\\Post::find(1)->comments->count();`),
    'demo',
    meta([
      { alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post },
    ])
  );
  assert.deepEqual(res.errors, []);
  assert.match(
    res.code,
    /\(await rt\.modelRelation\(\(await rt\.model\([^)]*\)\.find\(1\)\), "comments"\)\)\.count\(\)/
  );
});

test('relation-property: request-user and auth-user relation reads compile inline', () => {
  const userMeta = { ...meta(USER_MODELS), authUser: 'App\\Models\\User' };
  const reqRes = emitController(
    requestSource('return $request->user()->posts->count();'),
    'demo',
    userMeta
  );
  assert.deepEqual(reqRes.errors, []);
  assert.match(
    reqRes.code,
    /\(await rt\.modelRelation\(\(await v_request\.user\(\)\), "posts"\)\)\.count\(\)/
  );

  const authRes = emitController(source('return auth()->user()->posts;'), 'demo', userMeta);
  assert.deepEqual(authRes.errors, []);
  assert.match(authRes.code, /await rt\.modelRelation\(\(await rt\.auth\(\)\.user\(\)\), "posts"\)/);
});

test('relation-query: request-user and static-model query chains compile', () => {
  const userMeta = {
    ...meta(USER_MODELS),
    authUser: 'App\\Models\\User',
    paginationView: 'pagination::tailwind',
  };
  const paginateRes = emitController(
    requestSource(
      `return $request->user()->posts()->where('published', true)->latest()->paginate(5);`
    ),
    'demo',
    userMeta
  );
  assert.deepEqual(paginateRes.errors, []);
  assert.match(
    paginateRes.code,
    /rt\.paginate\(rt\.relationQuery\(\(await v_request\.user\(\)\), "posts"\)\.where\("published", true\)\.latest\(\), 5\)/
  );

  const findRes = emitController(
    requestSource('return $request->user()->posts()->findOrFail(7);'),
    'demo',
    userMeta
  );
  assert.deepEqual(findRes.errors, []);
  assert.match(
    findRes.code,
    /await rt\.relationQuery\(\(await v_request\.user\(\)\), "posts"\)\.findOrFail\(7\)/
  );

  const firstRes = emitController(
    requestSource(`return $request->user()->posts()->where('id', 1)->firstOrFail();`),
    'demo',
    userMeta
  );
  assert.deepEqual(firstRes.errors, []);
  assert.match(
    firstRes.code,
    /await rt\.relationQuery\(\(await v_request\.user\(\)\), "posts"\)\.where\("id", 1\)\.firstOrFail\(\)/
  );

  const staticRes = emitController(
    source(`return \\App\\Models\\Post::find(1)->comments()->where('approved', true)->get();`),
    'demo',
    meta([
      { alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post },
      { alias: 'Comment', fqcn: 'App\\Models\\Comment', notCompiled: [], relations: [] },
    ])
  );
  assert.deepEqual(staticRes.errors, []);
  assert.match(
    staticRes.code,
    /await rt\.relationQuery\(\(await rt\.model\([^)]*\)\.find\(1\)\), "comments"\)\.where\("approved", true\)\.get\(\)/
  );
});

test('relation-query: findOrFail and firstOrFail on a hasMany builder answer 404 like Laravel', async () => {
  const { Model } = await import('../../kernel/model.mjs');
  const rows = [];
  class Comment extends Model {
    static query() {
      let conds = [];
      const b = {
        where(k, v) {
          conds.push([k, v]);
          return b;
        },
        whereNotNull() {
          return b;
        },
        async first() {
          return rows.find((r) => conds.every(([k, v]) => String(r.get(k)) === String(v))) ?? null;
        },
        async get() {
          return rows.filter((r) => conds.every(([k, v]) => String(r.get(k)) === String(v)));
        },
      };
      return b;
    }
  }
  class Post extends Model {}
  Post.relations = {
    comments: { type: 'hasMany', model: Comment, foreignKey: 'post_id', localKey: 'id' },
  };
  rows.push(new Comment({ id: 1, post_id: 5 }), new Comment({ id: 2, post_id: 5 }));
  const rt = buildRt({}, { strict: false, db: {} });
  const post = new Post({ id: 5 });

  assert.equal((await rt.relationQuery(post, 'comments').findOrFail(1)).get('id'), 1);
  await assert.rejects(
    () => rt.relationQuery(post, 'comments').findOrFail(99),
    (e) => e.status === 404 && /not found/.test(e.message)
  );
  assert.equal((await rt.relationQuery(post, 'comments').where('id', 2).firstOrFail()).get('id'), 2);
  await assert.rejects(
    () => rt.relationQuery(post, 'comments').where('id', 99).firstOrFail(),
    (e) => e.status === 404
  );
});

test('relation-property: a relation read inside a closure fails the build instead of emitting await', () => {
  const res = emitController(
    source(`$post = \\App\\Models\\Post::find(1);
        $fn = function () use ($post) { return $post->comments; };
        return $fn();`),
    'demo',
    meta([{ alias: 'Post', fqcn: 'App\\Models\\Post', notCompiled: ['comments'], relations: RELATIONS.Post }])
  );
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /relation comments inside a closure/);
});
