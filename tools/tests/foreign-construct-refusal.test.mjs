// tools/tests/foreign-construct-refusal.test.mjs — fail closed on constructs
// outside the compiled subset.
//
// A route whose body uses an uncompiled facade method, unknown function/class,
// `eval` or a direct native-class instantiation must fail AT BUILD TIME with a
// structured LW code. Compiling it to a handler that throws at request time (or
// silently runs a different semantic) turns an unsupported construct into a
// production 500 or a silent divergence. This test probes the real controller
// compiler for a representative foreign-construct set and pins the fail-closed
// verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitController } from '../../compiler/src/controller.mjs';

const compile = (body) => {
  const src = [
    '<?php',
    'namespace App\\Http\\Controllers;',
    'class C {',
    '    public function demo() {',
    body.split('\n').map((l) => '        ' + l).join('\n'),
    '        return response("ok");',
    '    }',
    '}',
    '',
  ].join('\n');
  return emitController(src, 'demo', {
    routeUri: '/x',
    routeParams: [],
    authUser: null,
    models: [],
    views: [],
    policies: {},
    classes: {},
    storage: { defaultDisk: 'local', disks: ['local', 'public'] },
  });
};

const CASES = [
  {
    name: 'unsupported Cache facade method',
    body: "$x = Cache::lock('a', 10);",
    code: 'LW002',
    contains: 'Cache::lock() is not supported',
  },
  {
    name: 'unsupported Gate::authorize',
    body: "Gate::authorize('update', $post);",
    code: 'LW002',
    contains: 'Gate::authorize() is not supported',
  },
  {
    name: 'unsupported Auth::guard static guard',
    body: "Auth::guard('web');",
    code: 'LW002',
    contains: 'Auth::guard() is not supported',
  },
  {
    name: 'unsupported Mail::fake',
    body: 'Mail::fake();',
    code: 'LW002',
    contains: 'Mail::fake() is not supported',
  },
  {
    name: 'unknown PHP function',
    body: 'unknown_foreign_function(1);',
    code: 'LW001',
    contains: 'unknown_foreign_function',
  },
  {
    name: 'unknown app class static call',
    body: 'SomeForeignClass::run();',
    code: 'LW003',
    contains: 'SomeForeignClass',
  },
  {
    name: 'eval',
    body: "eval('return 1;');",
    code: 'LW002',
    contains: 'eval',
  },
  {
    name: 'direct native class instantiation',
    body: "$x = new \\PDO('sqlite::memory:');",
    code: 'LW002',
    contains: 'new PDO()',
  },
];

for (const c of CASES) {
  test(`foreign construct fails closed at build: ${c.name}`, () => {
    const res = compile(c.body);
    assert.equal(res.code, null, 'a refused controller must not emit a handler');
    assert.ok(res.errors.length >= 1, 'expected a build error');
    const e = res.errors[0];
    assert.equal(e.code, c.code);
    assert.ok(
      String(e.message).includes(c.contains),
      `refusal must name the construct (expected ${JSON.stringify(c.contains)} in ${JSON.stringify(e.message)})`
    );
  });
}
