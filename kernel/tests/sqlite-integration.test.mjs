// Real-SQL end-to-end checks: run the kernel query builder + Model layer against
// an in-memory SQLite (`node:sqlite`, Node >= 22) through a small D1-shaped
// adapter. This is the closest local stand-in for Cloudflare D1 and it verifies
// the generated SQL actually executes (joins, EXISTS subqueries, whereIn, soft
// deletes) instead of only string-matching it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { table } from '../db.mjs';
import { Model } from '../model.mjs';
import { createStorage } from '../storage.mjs';
import { buildRt } from '../../compiler/runtime/rt-from-context.mjs';
import { d1 } from './_helpers.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node without node:sqlite: the suite still runs, these tests skip.
}
const skip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22)';

class Comment extends Model {}
Comment.table = 'comments';
class Post extends Model {}
Post.table = 'posts';
// Laravel's default for a model that declares NEITHER list is `$guarded =
// ['*']` - every mass assignment throws MassAssignmentException
// (GuardsAttributes::isFillable()). A real app declares $fillable; the edge
// mirrors that, so the fixture does too.
Post.fillable = ['title', 'published', 'body', 'slug'];
Post.softDeletes = true;
Post.relations = { comments: { type: 'hasMany', model: Comment } };
class Note extends Model {}
Note.table = 'notes';
Post.relations.notes = { type: 'hasMany', model: Note };
Post.prototype.scopePublished = (q) => q.where('published', 1);
class Author extends Model {}
Author.table = 'authors';
class Book extends Model {}
Book.table = 'books';
Book.relations = { author: { type: 'belongsTo', model: Author } };
class Invoice extends Model {}
Invoice.table = 'invoices';
Invoice.fillable = ['amount', 'meta', 'paid', 'secret'];
Invoice.casts = { meta: 'json', amount: 'decimal:2', paid: 'boolean' };
Invoice.hidden = ['secret'];
Invoice.appends = ['label'];
Invoice.prototype.getLabelAttribute = function () {
  return 'inv-' + this.get('amount');
};
Invoice.prototype.setSecretAttribute = function (rt, value) {
  this.attributes.secret = String(value).toUpperCase();
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, published INTEGER, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER, body TEXT, votes INTEGER, deleted_at TEXT);
    CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, author_id INTEGER);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, post_id INTEGER, label TEXT);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount TEXT, meta TEXT, paid INTEGER, secret TEXT, created_at TEXT, updated_at TEXT);
  `);
  sqlite.exec(`
    INSERT INTO posts (id, title, published, created_at) VALUES
      (1, 'a', 1, '2024-01-02 03:04:05'),
      (2, 'b', 0, '2024-02-03 04:05:06'),
      (3, 'c', 1, '2024-02-04 05:06:07');
    INSERT INTO posts (id, title, published, created_at, deleted_at) VALUES (4, 'd', 1, '2024-02-05 06:07:08', '2020-01-01 00:00:00');
    INSERT INTO comments (id, post_id, body, votes) VALUES (10, 1, 'x', 5), (11, 1, 'y', 3), (12, 2, 'z', 1);
    -- Text labels: the aggregate probes for withSum/withMin (PHP 8.3 + SQLite).
    INSERT INTO notes (id, post_id, label) VALUES (20, 1, 'abc'), (21, 1, 'def'), (22, 1, '5'), (23, 1, NULL), (24, 3, NULL);
    INSERT INTO authors (id, name) VALUES (7, 'Ada'), (8, 'Bob');
    INSERT INTO books (id, title, author_id) VALUES (1, 'b1', 7), (2, 'b2', 8), (3, 'b3', NULL);
    INSERT INTO invoices (id, amount, meta, paid, secret, created_at, updated_at)
      VALUES (1, '10.5', '{"a":1}', 1, 'x', '2024-01-01 00:00:00', '2024-01-01 00:00:00');
  `);
  return d1(sqlite);
}

const ids = (rows) => rows.map((r) => r.get('id'));

test('sqlite: eager loading runs real batch whereIn', { skip }, async () => {
  const db = fixture();
  const posts = await Post.query(db).orderBy('id').with('comments').get();
  assert.deepEqual(ids(posts), [1, 2, 3]);
  assert.deepEqual(posts[0].getRelation('comments').all().map((c) => c.get('body')), ['x', 'y']);
  assert.deepEqual(posts[1].getRelation('comments').all().map((c) => c.get('body')), ['z']);
  assert.deepEqual(posts[2].getRelation('comments').all(), []);
});

test('sqlite: lazy hasOne relation returns one model or null', { skip }, async () => {
  const db = fixture();
  Post.relations.firstComment = { type: 'hasOne', model: Comment, foreignKey: 'post_id', localKey: 'id' };
  const post = new Post({ id: 1 });
  const first = await post.related(db, 'firstComment');
  assert.equal(first.get('id'), 10);
  assert.equal(post.relationLoaded('firstComment'), true);
  const empty = new Post({ id: 3 });
  assert.equal(await empty.related(db, 'firstComment'), null);
});

test('sqlite: belongsTo eager loading', { skip }, async () => {
  const db = fixture();
  const books = await Book.query(db).orderBy('id').with('author').get();
  assert.equal(books[0].getRelation('author').get('name'), 'Ada');
  assert.equal(books[1].getRelation('author').get('name'), 'Bob');
  assert.equal(books[2].getRelation('author'), null);
});

test('sqlite: whereHas / whereDoesntHave run correlated EXISTS', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereHas('comments').get()), [1, 2]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereDoesntHave('comments').get()), [3]);
  assert.deepEqual(
    ids(await Post.query(db).orderBy('id').whereHas('comments', (q) => q.where('body', 'x')).get()),
    [1]
  );
  assert.deepEqual(ids(await Book.query(db).orderBy('id').whereHas('author').get()), [1, 2]);
  assert.deepEqual(ids(await Book.query(db).orderBy('id').doesntHave('author').get()), [3]);
});

test('sqlite: withCount exposes comments_count', { skip }, async () => {
  const db = fixture();
  const posts = await Post.query(db).orderBy('id').withCount('comments').get();
  assert.deepEqual(posts.map((p) => p.get('comments_count')), [2, 1, 0]);
  assert.deepEqual(posts.map((p) => p.toJSON().comments_count), [2, 1, 0]);
  const one = await Post.query(db).where('id', 1).withCount('comments').first();
  assert.equal(one.get('comments_count'), 2);
});

test('sqlite: relation method filters/order apply to reads, relation queries and aggregates', { skip }, async () => {
  const db = fixture();
  class RComment extends Model {}
  RComment.table = 'comments';
  RComment.timestamps = false;
  RComment.fillable = ['post_id', 'body', 'votes'];
  class RPost extends Model {}
  RPost.table = 'posts';
  RPost.fillable = ['title', 'published', 'body', 'slug'];
  RPost.softDeletes = true;
  RPost.relations = {
    filteredComments: {
      type: 'hasMany',
      model: RComment,
      foreignKey: 'post_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'votes', operator: '>=', value: 3, boolean: 'and' },
        {
          type: 'Nested',
          boolean: 'and',
          wheres: [
            { type: 'Basic', column: 'body', operator: '=', value: 'x', boolean: 'and' },
            { type: 'Basic', column: 'body', operator: '=', value: 'y', boolean: 'or' },
          ],
        },
      ],
      orders: [{ column: 'id', direction: 'desc' }],
    },
    orComments: {
      type: 'hasMany',
      model: RComment,
      foreignKey: 'post_id',
      localKey: 'id',
      wheres: [
        { type: 'Basic', column: 'votes', operator: '>=', value: 3, boolean: 'and' },
        { type: 'Basic', column: 'body', operator: '=', value: 'z', boolean: 'or' },
      ],
    },
  };
  class RAuthor extends Model {}
  RAuthor.table = 'authors';
  class RBook extends Model {}
  RBook.table = 'books';
  RBook.relations = {
    activeAuthor: {
      type: 'belongsTo',
      model: RAuthor,
      foreignKey: 'author_id',
      ownerKey: 'id',
      wheres: [{ type: 'Basic', column: 'name', operator: '=', value: 'Ada', boolean: 'and' }],
    },
  };

  const post = new RPost({ id: 1 });
  const lazy = await post.related(db, 'filteredComments');
  assert.deepEqual(lazy.all().map((c) => c.get('id')), [11, 10]);

  const eager = await RPost.query(db).orderBy('id').with('filteredComments').get();
  assert.deepEqual(eager.map((p) => p.getRelation('filteredComments').all().map((c) => c.get('id'))), [[11, 10], [], []]);

  const counts = await RPost.query(db).orderBy('id').withCount('filteredComments').get();
  assert.deepEqual(counts.map((p) => p.get('filtered_comments_count')), [2, 0, 0]);
  const sums = await RPost.query(db).orderBy('id').withSum('filteredComments', 'votes').get();
  assert.deepEqual(sums.map((p) => p.get('filtered_comments_sum_votes')), [8, null, null]);
  const counted = new RPost({ id: 1 });
  await counted.loadCount(db, 'filteredComments');
  assert.equal(counted.get('filtered_comments_count'), 2);
  assert.equal(Object.prototype.hasOwnProperty.call(counted.attributes, 'filteredComments_count'), false);
  assert.equal(counted.relationLoaded('filteredComments'), false);
  assert.equal(counted.relationLoaded('filtered_comments_count'), false);
  const countedJson = counted.toJSON();
  assert.equal(countedJson.filtered_comments_count, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(countedJson, 'filteredComments_count'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(countedJson, 'filteredComments'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(countedJson, 'filtered_comments'), false);
  assert.deepEqual(ids(await RPost.query(db).orderBy('id').whereHas('filteredComments').get()), [1]);
  assert.deepEqual(
    ids(await RPost.query(db).orderBy('id').whereHas('filteredComments', (q) => q.where('body', 'y')).get()),
    [1]
  );
  assert.deepEqual(ids(await RPost.query(db).orderBy('id').doesntHave('filteredComments').get()), [2, 3]);
  assert.deepEqual(ids(await RPost.query(db).orderBy('id').has('filteredComments', '>=', 2).get()), [1]);

  // Laravel keeps a relation's top-level OR ungrouped; the compiled SQL must
  // preserve both the clause order and precedence (eager, lazy, whereHas).
  const orEager = await RPost.query(db).orderBy('id').with('orComments').get();
  assert.deepEqual(
    orEager.map((p) => p.getRelation('orComments').all().map((c) => c.get('id'))),
    [[10, 11], [12], []]
  );
  assert.deepEqual((await post.related(db, 'orComments')).all().map((c) => c.get('id')), [10, 11, 12]);
  assert.deepEqual(ids(await RPost.query(db).orderBy('id').whereHas('orComments').get()), [1, 2, 3]);
  assert.deepEqual(
    ids(await RPost.query(db).orderBy('id').whereHas('orComments', (q) => q.where('body', '!=', 'z')).get()),
    [1, 2, 3]
  );

  const books = await RBook.query(db).orderBy('id').with('activeAuthor').get();
  assert.equal(books[0].getRelation('activeAuthor').get('name'), 'Ada');
  assert.equal(books[1].getRelation('activeAuthor'), null);
  assert.deepEqual(ids(await RBook.query(db).orderBy('id').whereHas('activeAuthor').get()), [1]);
  assert.deepEqual(
    (await RBook.query(db).orderBy('id').withCount('activeAuthor').get()).map((b) => b.get('active_author_count')),
    [1, 0, 0]
  );

  const { buildRt } = await import('../../compiler/runtime/rt-from-context.mjs');
  const rt = buildRt(null, { db });
  const queried = await rt.relationQuery(post, 'filteredComments').get();
  assert.deepEqual(queried.all().map((c) => c.get('id')), [11, 10]);
  assert.deepEqual((await rt.relationQuery(new RPost({}), 'filteredComments').get()).all(), []);
  assert.equal(await rt.relationQuery(new RBook({ id: 2, author_id: 8 }), 'activeAuthor').first(), null);
  const created = await rt.relationQuery(post, 'filteredComments').create({ body: 'new', votes: 0 });
  assert.equal(created.get('post_id'), 1);
  assert.equal(await rt.relationQuery(post, 'filteredComments').where('id', created.get('id')).first(), null);
});

test('sqlite: a belongsTo relation query get() answers a Collection (rt.relationQuery)', { skip }, async () => {
  const db = fixture();
  class LAuthor extends Model {}
  LAuthor.table = 'authors';
  class LBook extends Model {}
  LBook.table = 'books';
  LBook.relations = {
    author: { type: 'belongsTo', model: LAuthor, foreignKey: 'author_id', ownerKey: 'id' },
  };
  const { buildRt } = await import('../../compiler/runtime/rt-from-context.mjs');
  const rt = buildRt(null, { db });
  const book = await LBook.find(db, 1);
  const authors = await rt.relationQuery(book, 'author').get();
  // Eloquent\Builder::get() returns a Collection for a relation query too.
  assert.equal(Array.isArray(authors), false);
  assert.equal(typeof authors.all, 'function');
  assert.equal(authors.count(), 1);
  assert.equal(authors.first().get('name'), 'Ada');
  const filtered = await rt.relationQuery(book, 'author').where('name', 'Ada').get();
  assert.deepEqual(filtered.all().map((a) => a.get('id')), [7]);
  // Null FK: BelongsTo::get() answers an empty Collection, not an array.
  const orphan = await LBook.find(db, 3);
  const none = await rt.relationQuery(orphan, 'author').get();
  assert.equal(Array.isArray(none), false);
  assert.equal(typeof none.all, 'function');
  assert.equal(none.count(), 0);
});

test('sqlite: soft deletes filter, withTrashed, restore, forceDelete', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(ids(await Post.query(db).orderBy('id').get()), [1, 2, 3]);
  assert.deepEqual(ids(await Post.withTrashed(db).orderBy('id').get()), [1, 2, 3, 4]);
  assert.deepEqual(ids(await Post.onlyTrashed(db).get()), [4]);
  const trashed = await Post.withTrashed(db).where('id', 4).first();
  await trashed.restore(db);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').get()), [1, 2, 3, 4]);
  await trashed.forceDelete(db);
  assert.deepEqual(ids(await Post.withTrashed(db).orderBy('id').get()), [1, 2, 3]);
});

test('sqlite: local scopes compose with real SQL', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(ids(await Post.query(db).orderBy('id').scope('published').get()), [1, 3]);
});

// DB::table($name) compiles to rt.dbTable(name) = table(db, name) - the raw
// query builder (no Eloquent model, so no soft-delete scope). This pins the
// builder chain the compiled DB::table surface emits, against real SQL.
test('sqlite: DB::table() query builder runs where/get/first/count over real SQL', { skip }, async () => {
  const db = fixture();
  // where + get: only the unpublished post (the raw builder has no soft-delete
  // scope). The raw builder answers PLAIN row objects (stdClass), not models.
  const rows = await table(db, 'posts').where('published', 0).get();
  assert.deepEqual(rows.map((r) => r.id), [2]);
  // orderBy + limit.
  const limited = await table(db, 'posts').orderBy('id').limit(2).get();
  assert.deepEqual(limited.map((r) => r.id), [1, 2]);
  // first() on a keyed filter.
  const one = await table(db, 'posts').where('id', 2).first();
  assert.equal(one.title, 'b');
  // count() over the whole table (4 posts, soft deletes not applied here).
  assert.equal(await table(db, 'posts').count(), 4);
});

test('sqlite: Model.create/find/save/delete round-trip', { skip }, async () => {
  const db = fixture();
  const created = await Post.create(db, { title: 'new', published: 1 });
  assert.equal(created.get('id'), 5);
  const found = await Post.find(db, 5);
  assert.equal(found.get('title'), 'new');
  found.set('title', 'edited');
  await found.save(db);
  assert.equal((await Post.find(db, 5)).get('title'), 'edited');
  await found.delete(db);
  assert.equal(await Post.find(db, 5), null);
  assert.equal((await Post.withTrashed(db).where('id', 5).first()).get('title'), 'edited');
});

test('sqlite: builder joins + aggregates execute', { skip }, async () => {
  const db = fixture();
  const rows = await table(db, 'books')
    .join('authors', 'authors.id', '=', 'books.author_id')
    .where('authors.name', 'Ada')
    .get();
  assert.deepEqual(rows.map((r) => r.title), ['b1']);
  const agg = await table(db, 'comments').sum('id');
  assert.equal(Number(agg), 33);
});

test('sqlite: where(fn) grouping, whereIn/between/like/column/notIn', { skip }, async () => {
  const db = fixture();
  const grouped = await table(db, 'posts')
    .where((q) => q.where('published', 1).orWhere('id', 2))
    .whereNotIn('id', [3])
    .orderBy('id')
    .get();
  assert.deepEqual(grouped.map((r) => r.id), [1, 2, 4]);
  const ranged = await table(db, 'posts').whereBetween('id', [2, 3]).orderBy('id').get();
  assert.deepEqual(ranged.map((r) => r.id), [2, 3]);
  const liked = await table(db, 'posts').whereLike('title', 'b%').get();
  assert.deepEqual(liked.map((r) => r.id), [2]);
  const cols = await table(db, 'books').whereColumn('id', '<', 'author_id').orderBy('id').get();
  assert.deepEqual(cols.map((r) => r.id), [1, 2]);
});

test('sqlite: whereDate/whereYear/whereMonth/whereDay execute', { skip }, async () => {
  const db = fixture();
  const rid = async (b) => (await b.get()).map((r) => r.id);
  assert.deepEqual(await rid(table(db, 'posts').whereDate('created_at', '2024-02-03')), [2]);
  assert.deepEqual(await rid(table(db, 'posts').whereYear('created_at', 2024).orderBy('id')), [1, 2, 3, 4]);
  assert.deepEqual(await rid(table(db, 'posts').whereMonth('created_at', 2)), [2, 3, 4]);
  assert.deepEqual(await rid(table(db, 'posts').whereDay('created_at', 4)), [3]);
  assert.deepEqual(await rid(table(db, 'posts').whereDay('created_at', '05')), [4]);
  assert.deepEqual(await rid(table(db, 'posts').whereTime('created_at', '03:04:05')), [1]);
});

test('sqlite: aggregates, groupBy/having, distinct', { skip }, async () => {
  const db = fixture();
  const b = table(db, 'comments');
  assert.equal(Number(await b.clone().count()), 3);
  assert.equal(Number(await b.clone().avg('id')), 11);
  assert.equal(Number(await b.clone().min('id')), 10);
  assert.equal(Number(await b.clone().max('id')), 12);
  const grouped = await table(db, 'comments')
    .selectRaw('post_id, COUNT(*) AS c')
    .groupBy('post_id')
    .havingRaw('COUNT(*) > ?', [1])
    .get();
  assert.deepEqual(grouped.map((r) => [r.post_id, Number(r.c)]), [[1, 2]]);
  const distinct = await table(db, 'comments').select('post_id').distinct().orderBy('post_id').get();
  assert.deepEqual(distinct.map((r) => r.post_id), [1, 2]);
});

test('sqlite: upsert (DO UPDATE / DO NOTHING), insertGetId', { skip }, async () => {
  const db = fixture();
  await table(db, 'settings').upsert([{ key: 'a', value: '1' }], 'key', ['value']);
  assert.equal((await table(db, 'settings').where('key', 'a').value('value')), '1');
  await table(db, 'settings').upsert([{ key: 'a', value: '2' }, { key: 'b', value: '9' }], 'key', ['value']);
  assert.equal((await table(db, 'settings').where('key', 'a').value('value')), '2');
  assert.equal((await table(db, 'settings').where('key', 'b').value('value')), '9');
  await table(db, 'settings').upsert([{ key: 'a', value: '3' }], 'key');
  assert.equal((await table(db, 'settings').where('key', 'a').value('value')), '2');
  const id = await table(db, 'books').insertGetId({ title: 'b4', author_id: 7 });
  assert.equal(Number(id), 4);
});

test('sqlite: increment/decrement, updateOrInsert, truncate', { skip }, async () => {
  const db = fixture();
  await table(db, 'posts').where('id', 1).increment('published');
  assert.equal(Number(await table(db, 'posts').where('id', 1).value('published')), 2);
  await table(db, 'posts').where('id', 1).decrement('published', 2);
  assert.equal(Number(await table(db, 'posts').where('id', 1).value('published')), 0);
  await table(db, 'posts').updateOrInsert({ id: 3 }, { title: 'c3' });
  assert.equal(await table(db, 'posts').where('id', 3).value('title'), 'c3');
  await table(db, 'posts').updateOrInsert({ id: 99 }, { title: 'new' });
  assert.equal(await table(db, 'posts').where('id', 99).value('title'), 'new');
  await table(db, 'comments').truncate();
  assert.equal(Number(await table(db, 'comments').count()), 0);
});

test('sqlite: chunk pages and paginate shape', { skip }, async () => {
  const db = fixture();
  const pages = [];
  await table(db, 'comments').orderBy('id').chunk(2, (rows, page) => {
    pages.push([page, rows.map((r) => r.id)]);
  });
  assert.deepEqual(pages, [[1, [10, 11]], [2, [12]]]);
  const paginated = await table(db, 'comments').orderBy('id').paginate(2, 2);
  assert.equal(paginated.total, 3);
  assert.equal(paginated.per_page, 2);
  assert.equal(paginated.current_page, 2);
  assert.equal(paginated.last_page, 2);
  assert.deepEqual(paginated.data.map((r) => r.id), [12]);
});

test('sqlite: pluck/value/exists/first', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(await table(db, 'comments').orderBy('id').pluck('body'), ['x', 'y', 'z']);
  assert.equal(await table(db, 'comments').orderBy('id').value('body'), 'x');
  assert.equal(await table(db, 'comments').where('body', 'zzz').exists(), false);
  assert.equal(await table(db, 'comments').where('body', 'z').exists(), true);
  assert.equal((await table(db, 'comments').where('body', 'zzz').first()), null);
});

test('sqlite: has(relation, operator, count) uses correlated COUNT', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(ids(await Post.query(db).orderBy('id').has('comments', '>=', 2).get()), [1]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').has('comments', '>=', 1).get()), [1, 2]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').has('comments', '=', 0).get()), [3]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').has('comments', '>', 0, (q) => q.where('votes', '>=', 3)).get()), [1]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereHasCount('comments', '<', 2).get()), [2, 3]);
  assert.throws(() => Post.query(db).has('comments', 'LIKE', 1), /unsupported has\(\) operator/);
  assert.throws(() => Post.query(db).has('nope'), /unknown relation/);
});

test('sqlite: withSum/withAvg/withMin/withMax expose aggregate attributes', { skip }, async () => {
  const db = fixture();
  const posts = await Post.query(db).orderBy('id').withSum('comments', 'votes').get();
  assert.deepEqual(posts.map((p) => p.get('comments_sum_votes')), [8, 1, null]);
  assert.deepEqual(posts.map((p) => p.toJSON().comments_sum_votes), [8, 1, null]);
  const avgs = await Post.query(db).orderBy('id').withAvg('comments', 'votes').get();
  assert.deepEqual(avgs.map((p) => p.get('comments_avg_votes')), [4, 1, null]);
  const mins = await Post.query(db).orderBy('id').withMin('comments', 'votes').get();
  assert.deepEqual(mins.map((p) => p.get('comments_min_votes')), [3, 1, null]);
  const maxes = await Post.query(db).orderBy('id').withMax('comments', 'votes').get();
  assert.deepEqual(maxes.map((p) => p.get('comments_max_votes')), [5, 1, null]);
  assert.throws(() => Post.query(db).withSum('comments'), /needs a column/);
  assert.throws(() => Post.query(db).withSum('nope', 'votes'), /unknown relation/);
});
test('sqlite: the aggregate is the SQL AGGREGATE, not Collection::sum', { skip }, async () => {
  const db = fixture();
  // `withSum`/`withAvg`/`withMin`/`withMax` compile to a real SQL sub-select
  // (`sprintf('%s(%s)', $function, $aggregateColumn)`,
  // QueriesRelationships::withAggregate :899), so a TEXT column answers SQLite's
  // coercion and the storage-class order - not Collection::sum()'s TypeError.
  // PHP 8.3 + SQLite, probed over ('abc','def','5',NULL): SUM 5.0,
  // AVG 1.6666666666666667, MIN the STRING '5' (byte order), MAX 'def'; a post
  // whose only value is NULL answers NULL for every function (not 0).
  const rows = await Post.query(db)
    .orderBy('id')
    .withSum('notes', 'label')
    .withAvg('notes', 'label')
    .withMin('notes', 'label')
    .withMax('notes', 'label')
    .get();
  assert.deepEqual(rows.map((r) => r.get('notes_sum_label')), [5, null, null]);
  assert.deepEqual(rows.map((r) => r.get('notes_avg_label')), [5 / 3, null, null]);
  assert.deepEqual(rows.map((r) => r.get('notes_min_label')), ['5', null, null]);
  assert.deepEqual(rows.map((r) => r.get('notes_max_label')), ['def', null, null]);
});
test('sqlite: whereBetween with a short value list binds NULL like PHP', { skip }, async () => {
  const db = fixture();
  // `whereBetween($col, $values)` pushes `cleanBindings($values)` - a SHORT list
  // binds fewer values than the two placeholders, and SQLite reads the missing
  // parameter as NULL, so the query matches nothing. PHP 8.3 + SQLite probed:
  // [1] -> 0 rows, [] -> 0 rows, [1,2,3] -> the first two. The executor's
  // `bindValue` maps the absent bound to null, so the compiled query cannot
  // reach node:sqlite with an `undefined` parameter (which would throw).
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereBetween('id', [1]).get()), []);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereBetween('id', []).get()), []);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereBetween('id', [1, 3]).get()), [1, 2, 3]);
  assert.deepEqual(ids(await Post.query(db).orderBy('id').whereNotBetween('id', [1]).get()), []);
});

test('sqlite: Model casts (json/decimal/boolean) + accessor/appends/hidden on real rows', { skip }, async () => {
  const db = fixture();
  const inv = await Invoice.find(db, 1);
  assert.equal(inv.get('amount'), '10.50');
  assert.deepEqual(inv.get('meta'), { a: 1 });
  assert.equal(inv.get('paid'), true);
  assert.equal(inv.get('secret'), 'x');
  const json = inv.toJSON();
  assert.equal(json.secret, undefined);
  assert.equal(json.label, 'inv-10.50');
  assert.equal(json.paid, true);
  assert.deepEqual(json.meta, { a: 1 });
});

test('sqlite: Model set/save round-trips mutators and casts through SQL', { skip }, async () => {
  const db = fixture();
  const inv = await Invoice.find(db, 1);
  inv.set('secret', 'abc'); // mutator upper-cases
  inv.set('meta', { b: 2 }); // json cast encoded on save
  inv.set('paid', false); // boolean cast -> 0, not a JS boolean
  await inv.save(db);
  const raw = await table(db, 'invoices').where('id', 1).first();
  assert.equal(raw.secret, 'ABC');
  assert.equal(raw.meta, '{"b":2}');
  assert.equal(Number(raw.paid), 0);
  assert.ok(raw.updated_at);
  assert.equal((await Invoice.find(db, 1)).get('paid'), false);
});

test('sqlite: builder binds booleans/Dates/undefined to D1-safe values', { skip }, async () => {
  const db = fixture();
  assert.deepEqual(
    (await table(db, 'posts').where('published', true).orderBy('id').get()).map((r) => r.id),
    [1, 3, 4]
  );
  await table(db, 'posts').where('id', 1).update({ published: false });
  assert.equal(Number(await table(db, 'posts').where('id', 1).value('published')), 0);
  await table(db, 'posts').where('id', 1).update({ updated_at: new Date('2024-05-06T07:08:09.000Z') });
  // Laravel binds a DateTimeInterface with the grammar's date format
  // ('Y-m-d H:i:s') - an ISO string never matches the stored TEXT column.
  assert.equal(await table(db, 'posts').where('id', 1).value('updated_at'), '2024-05-06 07:08:09');
  assert.equal(Number(await table(db, 'posts').where('title', undefined).count()), 0);
  await table(db, 'invoices').insert({ id: 2, amount: '1', meta: null, paid: true, secret: null });
  assert.equal(Number(await table(db, 'invoices').where('id', 2).value('paid')), 1);
});

test('sqlite: firstOrCreate/updateOrCreate/increment/refresh/findOrFail on real rows', { skip }, async () => {
  const db = fixture();
  const created = await Invoice.firstOrCreate(db, { secret: 'seed' }, { amount: '3' });
  assert.equal(created.get('secret'), 'SEED');
  assert.equal(Number(await Invoice.query(db).count()), 2);
  const again = await Invoice.firstOrCreate(db, { secret: 'SEED' }, { amount: '99' });
  assert.equal(again.get('id'), created.get('id'));
  assert.equal(again.get('amount'), '3.00');
  const updated = await Invoice.updateOrCreate(db, { id: created.get('id') }, { amount: '7' });
  assert.equal(updated.get('amount'), '7.00');
  assert.equal(await table(db, 'invoices').where('id', created.get('id')).value('amount'), '7');

  const post = await Post.find(db, 2);
  assert.equal(Number(post.get('published')), 0);
  // Laravel's increment() answers the affected-row count (the atomic
  // statement touched one row), not the new value.
  assert.equal(await post.increment(db, 'published', 2), 1);
  assert.equal(Number(await table(db, 'posts').where('id', 2).value('published')), 2);
  await table(db, 'posts').where('id', 2).update({ published: 9 });
  await post.refresh(db);
  assert.equal(Number(post.get('published')), 9);

  await assert.rejects(() => Post.findOrFail(db, 999), /Post not found: 999/);
});

test('sqlite: refresh reloads loaded relations and throws 404 when the row is gone', { skip }, async () => {
  const db = fixture();
  const post = await Post.query(db).where('id', 1).with('comments').first();
  assert.deepEqual(post.getRelation('comments').all().map((c) => c.get('body')), ['x', 'y']);

  // Model::refreshUsingQuery() reloads the relations loaded on the instance.
  await table(db, 'comments').insert({ id: 13, post_id: 1, body: 'w', votes: 0 });
  await post.refresh(db);
  assert.deepEqual(post.getRelation('comments').all().map((c) => c.get('body')).sort(), ['w', 'x', 'y']);

  await table(db, 'posts').where('id', 1).update({ title: 'a2' });
  await post.refresh(db);
  assert.equal(post.get('title'), 'a2');

  // Soft-deleted row: refresh reads without scopes (newQueryWithoutScopes()).
  await table(db, 'posts').where('id', 1).update({ deleted_at: '2024-01-01 00:00:00' });
  await post.refresh(db);
  assert.equal(post.exists, true);
  assert.equal(post.get('title'), 'a2');

  // Hard-deleted row: refreshUsingQuery()->firstOrFail() -> 404.
  await table(db, 'posts').where('id', 1).delete();
  await assert.rejects(
    () => post.refresh(db),
    (err) =>
      err.status === 404 &&
      err.phpClass === 'Illuminate\\Database\\Eloquent\\ModelNotFoundException' &&
      /No query results for model \[Post\]\./.test(err.message)
  );

  // Unsaved model: returns itself unchanged without querying.
  const fresh = new Post({ title: 'Fresh' });
  assert.equal(await fresh.refresh(db), fresh);
  assert.equal(fresh.exists, false);
  assert.equal(fresh.get('title'), 'Fresh');
});

test('sqlite: withCount on belongsTo, loadAggregate on one model', { skip }, async () => {
  const db = fixture();
  const books = await Book.query(db).orderBy('id').withCount('author').get();
  assert.deepEqual(books.map((b) => b.get('author_count')), [1, 1, 0]);
  const post = await Post.withTrashed(db).where('id', 1).withSum('comments', 'votes').first();
  assert.equal(post.get('comments_sum_votes'), 8);
  const loaded = await post.loadAggregate(db, ['comments', 'avg', 'votes']);
  assert.equal(loaded.get('comments_avg_votes'), 4);
  await assert.rejects(() => post.loadAggregate(db, ['comments', 'median', 'votes']), /unknown aggregate/);
});

test('sqlite: updateOrInsert changes only one matching row', { skip }, async () => {
  const db = fixture();
  const result = await table(db, 'posts').updateOrInsert({ published: 1 }, { title: 'changed' });
  assert.equal(result.changes, 1);
  assert.equal(await table(db, 'posts').where('title', 'changed').count(), 1);
});

test('sqlite: unions bind operands and apply ordering and limits to the compound result', { skip }, async () => {
  const db = fixture();
  const left = () => table(db, 'posts').select('id').where('published', 1).orderBy('id').limit(2);
  const right = () => table(db, 'posts').select('id').where('id', 1);
  assert.deepEqual((await left().union(right()).orderBy('id').get()).map((row) => row.id), [1, 3]);
  assert.deepEqual((await left().unionAll(right()).orderByDesc('id').limit(2).get()).map((row) => row.id), [3, 1]);
  const page = await left().unionAll(right()).orderByDesc('id').paginate(1, 2);
  assert.equal(page.total, 3);
  assert.deepEqual(page.data.map((row) => row.id), [1]);
});

test('sqlite: grouped and distinct pagination count result rows', { skip }, async () => {
  const db = fixture();
  const posts = () => table(db, 'posts').select('published').orderBy('published');
  for (const query of [posts().groupBy('published'), posts().distinct()]) {
    const page = await query.paginate(1, 2);
    assert.equal(page.total, 2);
    assert.equal(page.last_page, 2);
    assert.deepEqual(page.data.map((row) => row.published), [1]);
  }
});

test('sqlite: BigInt int64 binds and increments as exact INTEGER', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE bigints (id INTEGER, n INTEGER)');
  const db = d1(sqlite);
  const id = 9007199254740993n;
  await table(db, 'bigints').insert({ id, n: 0 });
  await table(db, 'bigints').where('id', id).increment('n', id);
  const row = sqlite
    .prepare('SELECT CAST(id AS TEXT) AS id, CAST(n AS TEXT) AS n FROM bigints')
    .get();
  assert.equal(row.id, '9007199254740993');
  assert.equal(row.n, '9007199254740993');
  assert.equal(Number(await table(db, 'bigints').where('id', id).count()), 1);
});

test('sqlite: model integer hydration, casts, aggregates and finds keep int64 exact', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec('CREATE TABLE audit_records (id INTEGER PRIMARY KEY, label TEXT, big_int INTEGER)');
    const db = d1(sqlite);
    const min = -9223372036854775808n;
    const max = 9223372036854775807n;
    const mid = 9007199254740993n;
    for (const row of [
      { id: 1, label: 'near-safe', big_int: 9007199254740991 },
      { id: 2, label: 'pow53', big_int: 9007199254740992n },
      { id: 3, label: 'mid', big_int: mid },
      { id: 4, label: 'max', big_int: max },
      { id: 5, label: 'min', big_int: min },
    ]) await table(db, 'audit_records').insert(row);
    class AuditRecord extends Model {}
    AuditRecord.table = 'audit_records';
    AuditRecord.fillable = ['label', 'big_int'];
    AuditRecord.casts = { big_int: 'integer', label: 'string' };
    AuditRecord.timestamps = false;

    const rows = await AuditRecord.query(db).orderBy('id').get();
    assert.deepEqual(rows.map((r) => r.get('big_int')), [9007199254740991, 9007199254740992n, mid, max, min]);
    const midRow = rows[2];
    const rt = buildRt(null, { runtime: true, db });
    assert.equal(rt.str(midRow.get('big_int')), '9007199254740993');
    assert.equal(rt.str(rows[0].get('big_int')), '9007199254740991');
    assert.equal(rt.str(rows[1].get('big_int')), '9007199254740992');
    assert.equal(rt.add(midRow.get('big_int'), 1), 9007199254740994n);
    assert.equal(rt.sub(max, 1), 9223372036854775806n);
    assert.equal(rt.div(min, 2), -4611686018427387904n);
    assert.equal(rt.mod(mid, 10), 3);
    assert.equal(rt.abs(mid), mid);
    assert.equal(rt.neg(mid), -mid);
    assert.equal(rt.json_encode({ id: midRow.get('big_int') }), '{"id":9007199254740993}');
    assert.equal(rt.number_format(midRow.get('big_int'), 0), '9,007,199,254,740,993');

    const found = await AuditRecord.findOrFail(db, 3);
    assert.equal(found.get('id'), 3);
    assert.equal(found.get('big_int'), mid);
    sqlite.exec('CREATE TABLE audit_bigids (id INTEGER PRIMARY KEY, label TEXT)');
    sqlite.exec("INSERT INTO audit_bigids (id, label) VALUES (9007199254740993, 'bigid')");
    class AuditBigid extends Model {}
    AuditBigid.table = 'audit_bigids';
    AuditBigid.primaryKey = 'id';
    AuditBigid.timestamps = false;
    const bigid = await AuditBigid.findOrFail(db, '9007199254740993');
    assert.equal(bigid.get('id'), mid);
    assert.equal(rt.str(bigid.get('id')), '9007199254740993');
    assert.equal(rt.json_encode({ id: bigid.get('id'), id_str: rt.str(bigid.get('id')) }), '{"id":9007199254740993,"id_str":"9007199254740993"}');
    const bigidPage = await AuditBigid.query(db).orderBy('id').paginate(1, 1);
    assert.equal(bigidPage.total, 1);
    assert.equal(bigidPage.per_page, 1);
    assert.equal(bigidPage.current_page, 1);
    assert.equal(bigidPage.last_page, 1);
    assert.equal(bigidPage.data.length, 1);
    assert.equal(bigidPage.data[0].get('id'), 9007199254740993n);
    assert.equal(rt.str(bigidPage.data[0].get('id')), '9007199254740993');
    const wheres = await AuditRecord.query(db).where('big_int', mid).get();
    assert.equal(wheres.length, 1);
    assert.equal(wheres[0].get('id'), 3);
    assert.equal(await AuditRecord.query(db).max('big_int'), max);
    assert.equal(await AuditRecord.query(db).min('big_int'), min);
    assert.equal(await AuditRecord.query(db).where('big_int', mid).sum('big_int'), mid);
    assert.equal(await AuditRecord.query(db).where('big_int', mid).value('big_int'), mid);
  } finally {
    sqlite.close();
  }
});

test('sqlite: D1 storage preserves binary bytes and byte-string length through getText/getBytes', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = d1(sqlite);
    const storage = createStorage({ d1: db, secret: 'test' });
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xc3, 0xa9]);
    await storage.put('img.bin', bytes);
    const text = await storage.getText('img.bin');
    const rt = buildRt({}, { strict: false, data: {} });
    assert.equal(rt.strlen(text), 7);
    assert.equal(rt.strlen(rt.substr(text, 0, 3)), 3);
    assert.equal(rt.json_encode(text), false);
    assert.deepEqual(Array.from(await storage.getBytes('img.bin')), Array.from(bytes));
    assert.equal(sqlite.prepare('SELECT size FROM lw_blobs WHERE key = ?').get('img.bin').size, 7);

    const bad = String.fromCharCode(0xdcff);
    await storage.put('bad.bin', bad);
    const back = await storage.getText('bad.bin');
    assert.equal(rt.strlen(back), 1);
    assert.equal(rt.mb_strlen(back), 1);
    assert.equal(rt.json_encode(back), false);
  } finally {
    sqlite.close();
  }
});
