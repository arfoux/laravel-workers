// Route-model binding at the compiled rung's runtime (`rt.model().findOrFail`):
// the compiled controller passes the route segment plus the model's route key /
// binding field / soft-delete / scoped-binding options. These tests execute the
// emitted lookup against a real SQLite database (D1-shaped adapter).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Model } from '../model.mjs';
import { buildRt } from '../../compiler/runtime/rt-from-context.mjs';
import { d1 } from './_helpers.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node without node:sqlite: the suite still runs, these tests skip.
}
const skip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22)';

class User extends Model {}
User.table = 'users';
class Post extends Model {}
Post.table = 'posts';
Post.fillable = ['title', 'slug', 'user_id'];
Post.softDeletes = true;
User.relations = {
  posts: { type: 'hasMany', model: Post, foreignKey: 'user_id', localKey: 'id' },
};

const MODELS = {
  'App\\Models\\User': User,
  'App\\Models\\Post': Post,
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      title TEXT,
      slug TEXT UNIQUE,
      user_id INTEGER,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    );
    INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');
    INSERT INTO posts (id, title, slug, user_id, deleted_at) VALUES
      (1, 'Hello', 'hello', 1, NULL),
      (2, 'Draft', 'draft', 2, NULL),
      (3, 'Gone', 'gone', 1, '2024-01-01 00:00:00');
  `);
  const db = d1(sqlite);
  return { db, rt: buildRt(null, { db, models: MODELS }) };
}

const is404 = (err) => err && err.status === 404 && /not found/.test(err.message);

test('route-model binding: findOrFail binds key/route field, hides trashed unless withTrashed, fails loud', { skip }, async () => {
  const { rt } = fixture();
  const PostApi = rt.model('App\\Models\\Post');

  const post = await PostApi.findOrFail(1);
  assert.equal(post.exists, true);
  assert.equal(post.get('title'), 'Hello');
  await assert.rejects(() => PostApi.findOrFail(999), is404);
  await assert.rejects(() => PostApi.findOrFail('nope'), is404);

  // Route::get('/posts/{post:slug}') / a model getRouteKeyName() = 'slug'.
  const bySlug = await PostApi.findOrFail('draft', { field: 'slug', withTrashed: false });
  assert.equal(bySlug.get('id'), 2);
  await assert.rejects(() => PostApi.findOrFail('ghost', { field: 'slug' }), is404);

  // Soft-deleted row: default lookup 404s; ->withTrashed() binds by id and field.
  await assert.rejects(() => PostApi.findOrFail(3), is404);
  await assert.rejects(() => PostApi.findOrFail('gone', { field: 'slug', withTrashed: false }), is404);
  assert.equal((await PostApi.findOrFail(3, { withTrashed: true })).get('title'), 'Gone');
  assert.equal((await PostApi.findOrFail('gone', { field: 'slug', withTrashed: true })).get('id'), 3);

  // Unknown generated model: fail loud, never a silent empty model.
  assert.throws(() => rt.model('App\\Models\\Ghost'), /unknown model/);
  assert.throws(() => rt.newModel('App\\Models\\Ghost'), /unknown model/);
});

test('route-model binding: scoped binding constrains by parent relation; optional segment builds fresh model', { skip }, async () => {
  const { rt } = fixture();
  const UserApi = rt.model('App\\Models\\User');
  const PostApi = rt.model('App\\Models\\Post');
  const alice = await UserApi.findOrFail(1);
  const bob = await UserApi.findOrFail(2);

  assert.equal((await PostApi.findOrFail(1, { parent: alice, relation: 'posts' })).get('title'), 'Hello');
  assert.equal((await PostApi.findOrFail(2, { parent: bob, relation: 'posts' })).get('title'), 'Draft');
  // The child exists but belongs to another parent: scoped binding 404s.
  await assert.rejects(() => PostApi.findOrFail(2, { parent: alice, relation: 'posts' }), is404);

  // Custom binding field within the scope (`{post:slug}` on a scoped route).
  const scopedSlug = await PostApi.findOrFail('hello', { field: 'slug', parent: alice, relation: 'posts' });
  assert.equal(scopedSlug.get('id'), 1);
  await assert.rejects(
    () => PostApi.findOrFail('draft', { field: 'slug', parent: alice, relation: 'posts' }),
    is404
  );

  // Child soft-delete + scope: default 404, withTrashed still constrained by parent.
  await assert.rejects(() => PostApi.findOrFail(3, { parent: alice, relation: 'posts' }), is404);
  assert.equal(
    (await PostApi.findOrFail(3, { parent: alice, relation: 'posts', withTrashed: true })).get('title'),
    'Gone'
  );
  await assert.rejects(
    () => PostApi.findOrFail(3, { parent: bob, relation: 'posts', withTrashed: true }),
    is404
  );

  // Optional route parameter absent: container->make(Post::class) — fresh model.
  const fresh = rt.newModel('App\\Models\\Post');
  assert.ok(fresh instanceof Post);
  assert.equal(fresh.exists, false);
  assert.equal(fresh.get('title'), null);
});
