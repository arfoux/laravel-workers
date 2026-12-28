// compiler/tests/model-mutator.test.mjs — Eloquent set mutators compile.
//
// Laravel's classic mutator `setTitleAttribute($value)` writes the raw bag
// `$this->attributes['title']` itself; its return value is ignored. The build
// now compiles the body onto the generated model class, and Model::set() calls
// it with the runtime before the normal cast path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileOneMethod } from '../src/classes.mjs';
import { buildRt } from '../runtime/rt-from-context.mjs';

const SOURCE = `<?php
namespace App\\Models;
class Post
{
    public function setTitleAttribute($value): void
    {
        $this->attributes['title'] = strtoupper(trim((string) $value));
    }

    public function setSummaryAttribute($value): void
    {
        $this->attributes['summary'] = $this->attributes['title'] . ' / ' . (string) $value;
    }

    public function setNicknameAttribute($value): void
    {
        $this->attributes['nickname'] = 'kept:' . (string) $value;
        return 'ignored';
    }
}
`;

function compileMutator(name) {
  const dir = mkdtempSync(join(tmpdir(), 'lw-mutator-'));
  const file = join(dir, 'Post.php');
  writeFileSync(file, SOURCE, 'utf8');
  return compileOneMethod('App\\Models\\Post', file, name, {});
}

test('model-mutator: the body compiles to a synchronous function (rt, value)', () => {
  for (const method of ['setTitleAttribute', 'setSummaryAttribute']) {
    const res = compileMutator(method);
    assert.equal(res.error, undefined, res.error);
    assert.match(res.js, /^function \(rt, v_value\)/);
    assert.doesNotMatch(res.js, /\basync\b/);
  }
});

test('model-mutator: Model.set runs the mutator, ignores its return, and marks the written key dirty', async () => {
  const title = compileMutator('setTitleAttribute');
  const summary = compileMutator('setSummaryAttribute');
  const nickname = compileMutator('setNicknameAttribute');
  assert.equal(title.error, undefined, title.error);
  assert.equal(summary.error, undefined, summary.error);
  assert.equal(nickname.error, undefined, nickname.error);
  buildRt({}, { http: {} });

  const { Model } = await import('../../kernel/model.mjs');
  class Post extends Model {}
  Post.table = 'posts';
  Post.fillable = ['title', 'summary'];
  Post.casts = { title: 'hashed' };
  Post.prototype.setTitleAttribute = (0, eval)('(' + title.js + ')');
  Post.prototype.setSummaryAttribute = (0, eval)('(' + summary.js + ')');
  Post.prototype.setNicknameAttribute = (0, eval)('(' + nickname.js + ')');

  const post = new Post();
  const returned = post.set('title', '  hello edge  ');
  assert.equal(returned, post, 'Eloquent setters return the model');
  assert.equal(post.attributes.title, 'HELLO EDGE', 'the mutator writes the raw attribute directly');
  assert.notEqual(post.attributes.title, undefined, 'the hashed cast does not replace a mutator');
  assert.equal(post.isDirty('title'), true);
  assert.equal(post.get('title'), 'HELLO EDGE');

  post.set('summary', 'intro');
  assert.equal(post.attributes.summary, 'HELLO EDGE / intro');
  assert.equal(post.isDirty('summary'), true);

  const ret = post.set('nickname', 'ada');
  assert.equal(ret, post, 'a mutator return value is ignored; set() still returns the model');
  assert.equal(post.attributes.nickname, 'kept:ada');
});
