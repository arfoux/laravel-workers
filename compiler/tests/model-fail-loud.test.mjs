// Eloquent fail-loud boundaries in controller emission: static helpers the
// compiled rung does not execute (firstOrCreate/updateOrCreate/firstOrNew) and
// casts the compiled model cannot carry (enum, encrypted, custom cast classes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitController } from '../src/controller.mjs';

const META = {
  routeUri: '/posts',
  routeParams: [],
  models: [{ alias: 'Post', fqcn: 'App\\Models\\Post', routeKey: 'id', primaryKey: 'id' }],
  views: [],
};

function emitBody(body, meta = META) {
  const src =
    '<?php\n' +
    'namespace App\\Http\\Controllers;\n' +
    'use App\\Models\\Post;\n' +
    'class C {\n' +
    '    public function store()\n' +
    '    {\n' +
    `        ${body}\n` +
    '    }\n' +
    '}\n';
  return emitController(src, 'store', meta);
}

test('emit: static firstOrCreate/updateOrCreate/firstOrNew fail the build (LW003)', () => {
  const cases = [
    ["Post::firstOrCreate(['slug' => 'a'], ['title' => 'b'])", 'firstOrCreate'],
    ["Post::updateOrCreate(['slug' => 'a'], ['title' => 'b'])", 'updateOrCreate'],
    ["Post::firstOrNew(['slug' => 'a'])", 'firstOrNew'],
  ];
  for (const [call, method] of cases) {
    const res = emitBody(`return response()->json(${call});`);
    assert.equal(res.code, null, `${method} must not compile`);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].code, 'LW003');
    assert.match(res.errors[0].message, new RegExp(`unsupported static call Post::${method}\\(\\)`));
  }

  // Control: Post::create() is still compiled (runtime helper path unchanged).
  const ok = emitBody("return response()->json(Post::create(['title' => 'b']));");
  assert.deepEqual(ok.errors, []);
  assert.match(ok.code, /rt\.model\("Post"\)\.create\(/);
});

test('emit: enum, encrypted and custom casts fail the build (LW003)', () => {
  const cases = [
    ['status', 'App\\Enums\\Status'],
    ['payload', 'encrypted'],
    ['meta', 'App\\Casts\\Meta'],
  ];
  for (const [column, cast] of cases) {
    const meta = {
      ...META,
      models: [{ ...META.models[0], unsupportedCasts: [{ column, cast }] }],
    };
    const res = emitBody('return response()->json(Post::find(1));', meta);
    assert.equal(res.code, null, `${cast} must not compile`);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].code, 'LW003');
    assert.match(res.errors[0].message, /cast\(s\) the compiled model does not execute/);
    assert.ok(res.errors[0].message.includes(`${column} => ${cast}`), res.errors[0].message);
  }
});
