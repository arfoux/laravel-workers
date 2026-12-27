#!/usr/bin/env node
// compiler/tests/rt-blade.test.mjs — the Blade runtime answers what Laravel answers.
//
// The A36 audit found four divergences between the Blade emulation and Laravel
// 13: the `@json` body lost Laravel's HEX flags and its depth, the `@yield`
// default and the inline `@section` content were not escaped, and a `@foreach`
// over a Collection ran the body ONCE with the whole array.
//
// The PHP in this file is what Laravel 13's Blade compiler writes for a
// template (the vendored Illuminate\View\Compilers\BladeCompiler); the runtime
// is fed the TRANSPILED form of it - the same calls the compiled worker makes.
// The expectations come from Laravel 13's own source and from PHP 8.3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile as compileBlade } from 'blade2php';
import { buildRt } from '../runtime/rt-from-context.mjs';
import { transpile } from '../src/transpiler.mjs';

// The compiled Blade of a template: `transpile()` it (the compiler the build
// uses) and run it against the runtime.
function runView(php, data) {
  const { code, errors } = transpile(php, {});
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const inner = code.replace(/^export default function main\(rt\)\s*\{\n?/, '').replace(/\n\}\n?$/, '');
  const main = new Function('rt', inner);
  const rt = buildRt({}, { strict: false, data: data || {} });
  main(rt);
  return rt.__output;
}

// The compiled Blade of `@foreach ($collection as $item) ... @endforeach` with
// the loop bookkeeping (Illuminate\View\Compilers\Concerns\CompilesLoops:105).
const FOREACH_PHP =
  '<?php $__currentLoopData = $collection; $__env->addLoop($__currentLoopData); ' +
  'foreach($__currentLoopData as $item): $__env->incrementLoopIndices(); $loop = $__env->getLastLoop(); ?>' +
  '<?php echo e($item["t"]); ?>:<?php echo e($loop->iteration); ?>/<?php echo e($loop->count); ?>' +
  ':<?php echo e($loop->last ? "last" : "more"); ?> ' +
  '<?php endforeach; $__env->popLoop(); $loop = $__env->getLastLoop(); ?>';

test('rt-blade: @json writes the HEX flags Laravel compiles (the escaped body)', () => {
  // Illuminate\View\Compilers\Concerns\CompilesJson:12 - `@json($x)` compiles to
  // `json_encode($x, JSON_HEX_TAG|JSON_HEX_APOS|JSON_HEX_AMP|JSON_HEX_QUOT, 512)`
  // (CompilesJson:28). PHP: json_encode(['a' => '<b> & \'c\' "d"'], 15, 512)
  //   => {"a":"\u003Cb\u003E \u0026 \u0027c\u0027 \u0022d\u0022"}
  const out = runView('<?php echo json_encode($rows, 15, 512) ?>', { rows: { a: '<b> & \'c\' "d"' } });
  assert.equal(out, '{"a":"\\u003Cb\\u003E \\u0026 \\u0027c\\u0027 \\u0022d\\u0022"}');
  // The key is escaped too (PHP: json_encode(['k<v' => 1], 15, 512) => {"k\u003Cv":1}).
  const keyed = runView('<?php echo json_encode($rows, 15, 512) ?>', { rows: { 'k<v': 1 } });
  assert.equal(keyed, '{"k\\u003Cv":1}');
  // The slashes stay escaped (PHP's json_encode escapes them by default).
  const url = runView('<?php echo json_encode($rows, 15, 512) ?>', {
    rows: { url: 'https://a.test/x?y=1&z=2' },
  });
  assert.equal(url, '{"url":"https:\\/\\/a.test\\/x?y=1\\u0026z=2"}');
});

test('rt-blade: @json returns false past the depth (PHP: Maximum stack depth exceeded)', () => {
  const rt = buildRt({}, { strict: false });
  // PHP: json_encode([[1]], 0, 1) => false ; json_encode([[1]], 0, 2) => "[[1]]"
  assert.equal(rt.json_encode([[1]], 0, 1), false);
  assert.equal(rt.json_encode([[1]], 0, 2), '[[1]]');
  // A scalar is no level (PHP: json_encode('x', 0, 0) => "x").
  assert.equal(rt.json_encode('x', 0, 0), '"x"');
  // An empty array is one level (PHP: json_encode([], 0, 0) => false).
  assert.equal(rt.json_encode([], 0, 0), false);
  // The default depth is PHP's (512) and the default flags are PHP's (none).
  assert.equal(rt.json_encode({ a: '<b>' }), '{"a":"<b>"}');
  assert.equal(rt.json_encode({ a: '<b>' }, 0, 512), '{"a":"<b>"}');
});

test('rt-blade: json_encode() flags are ported byte for byte', () => {
  const rt = buildRt({}, { strict: false });
  // PHP 8.3 (probed): JSON_UNESCAPED_UNICODE 256 writes the raw UTF-8,
  // JSON_UNESCAPED_SLASHES 64 leaves the slash, the HEX flags (15) escape
  // <, &, ' and ", JSON_PRETTY_PRINT 128 indents with four spaces and
  // JSON_FORCE_OBJECT 16 turns an array into an object.
  assert.equal(rt.json_encode({ a: 'é' }, 256, 512), '{"a":"é"}');
  assert.equal(rt.json_encode({ u: 'a/b' }, 64, 512), '{"u":"a/b"}');
  assert.equal(rt.json_encode({ a: '<' }, 15, 512), '{"a":"\\u003C"}');
  assert.equal(rt.json_encode({ a: [1, 2] }, 128, 512), '{\n    "a": [\n        1,\n        2\n    ]\n}');
  assert.equal(rt.json_encode([], 16, 512), '{}');
  assert.equal(rt.json_encode([1], 16, 512), '{"0":1}');
  // A flag outside the ported set still fails loud, and so does a doc flag the
  // edge cannot honour for certain (JSON_PARTIAL_OUTPUT_ON_ERROR).
  assert.throws(() => rt.json_encode({ a: 1 }, 512, 512), /not supported at the edge/);
  assert.throws(() => rt.json_encode({ a: 1 }, 2048, 512), /not supported at the edge/);
});

test('rt-blade: @yield escapes the default (Laravel escapes it too)', () => {
  // Illuminate\View\Concerns\ManagesLayouts:157 - yieldContent() escapes the
  // default: e($default) (htmlspecialchars with ENT_QUOTES -
  // Illuminate\Support\helpers:138).
  // PHP: e('<b>Default & "x"</b>') => &lt;b&gt;Default &amp; &quot;x&quot;&lt;/b&gt;
  const out = runView("<?php echo $__env->yieldContent('title', $default); ?>", {
    default: '<b>Default & "x"</b>',
  });
  assert.equal(out, '&lt;b&gt;Default &amp; &quot;x&quot;&lt;/b&gt;');
  // A section that exists wins over the (escaped) default.
  const withSection = runView(
    "<?php $__env->startSection('title', $content); ?><?php echo $__env->yieldContent('title', $default); ?>",
    { content: 'Kept', default: '<b>Default</b>' }
  );
  assert.equal(withSection, 'Kept');
});

test('rt-blade: @section escapes the inline content (the block form stays raw)', () => {
  // Illuminate\View\Concerns\ManagesLayouts:53 - startSection() escapes the
  // inline content: e($content).
  // PHP: e('<b>Hi & "x"</b>') => &lt;b&gt;Hi &amp; &quot;x&quot;&lt;/b&gt;
  const out = runView(
    "<?php $__env->startSection('side', $content); ?><?php echo $__env->yieldContent('side'); ?>",
    { content: '<b>Hi & "x"</b>' }
  );
  assert.equal(out, '&lt;b&gt;Hi &amp; &quot;x&quot;&lt;/b&gt;');
  // The BLOCK form (@section ... @endsection) is raw on both sides
  // (ManagesLayouts:118 - stopSection() keeps the captured output).
  const block = runView(
    "<?php $__env->startSection('side'); ?><?php echo '<b>raw</b>'; ?>" +
      "<?php $__env->stopSection(); ?><?php echo $__env->yieldContent('side'); ?>"
  );
  assert.equal(block, '<b>raw</b>');
});

test('rt-blade: @foreach over a Collection runs the body once per item', () => {
  // Illuminate\Collections\Collection::getIterator() - the iteration yields the
  // ITEMS (not the fields of the wrapper), and count($collection) is the number
  // of the items (Illuminate\View\Concerns\ManagesLoops:25 - the loop's count).
  const rt = buildRt({}, { strict: false });
  // The Collection of the CONTROLLER's rt (a view renders with its own rt).
  const collection = rt.collect([{ t: 'a' }, { t: 'b' }, { t: 'c' }]);
  assert.equal(runView(FOREACH_PHP, { collection }), 'a:1/3:more b:2/3:more c:3/3:last ');
});

test('rt-blade: a Collection spreads its items (the paginator is untouched)', () => {
  const rt = buildRt({}, { strict: false });
  // PHP: [...collect([1,2,3])] => [1,2,3]
  assert.deepEqual(rt.spread(rt.collect([1, 2, 3])), [1, 2, 3]);
  // A PHP array with an "items" key is NOT a Collection: it stays an array.
  assert.deepEqual(rt.spread({ items: [1, 2] }), [[1, 2]]);
});

// ---- the app's timezone (M70) ----------------------------------------------
//
// Laravel sets PHP's default timezone from `config('app.timezone')`, and every
// Carbon date renders in it. Probed with the vendored Laravel 13 / PHP 8.3,
// `app.timezone = Asia/Jakarta` (UTC+7), instant 1761177600:
//   format('Y-m-d H:i:s') = "2025-10-23 07:00:00"
//   toDateTimeString()    = "2025-10-23 07:00:00"
//   toDateString()        = "2025-10-23"
//   timezoneName          = "Asia/Jakarta"
//   Carbon::today()       = the zone's midnight
// The compiled rung used to render UTC only, so every date in a body differed
// from Laravel's for a non-UTC app.

test('rt.now() renders in the app timezone, not UTC', () => {
  const rt = buildRt(
    {},
    {
      strict: false,
      config: { 'app.timezone': 'Asia/Jakarta' },
      http: { clock: () => 1761177600 },
    }
  );
  const now = rt.now();
  assert.equal(now.format('Y-m-d H:i:s'), '2025-10-23 07:00:00');
  assert.equal(now.toDateTimeString(), '2025-10-23 07:00:00');
  assert.equal(now.toDateString(), '2025-10-23');
  assert.equal(now.timezoneName, 'Asia/Jakarta');
  // The instant itself does not move: only the rendering is local.
  assert.equal(now.getTimestamp(), 1761177600);
});

test('a UTC app still renders UTC (the fast path)', () => {
  const rt = buildRt(
    {},
    { strict: false, config: { 'app.timezone': 'UTC' }, http: { clock: () => 1761177600 } }
  );
  assert.equal(rt.now().format('Y-m-d H:i:s'), '2025-10-23 00:00:00');
  assert.equal(rt.now().timezoneName, 'UTC');
});

// ---- a typed route parameter (audit row A59) -------------------------------
//
// PHP 8's coercive typing, probed with PHP 8.3 for a scalar parameter whose
// value arrives as a string (a route segment):
//   int('12') = 12, int('12.5') = 12 (a deprecation, not an error),
//   int(' 7 ') = 7, int('abc')/int('12abc')/int('') = TypeError,
//   float('abc') = TypeError, string('abc') = 'abc'.
// The edge used intval()/floatval(), which answer 0 for "abc" - a 200 with a
// wrong value where Laravel answers 500.

test('rt.param coerces like PHP 8 and throws where PHP throws', () => {
  const rt = buildRt({}, { strict: false });
  const p = (v, type) => rt.param({ n: v }, 'n', type, false, null);

  assert.equal(p('12', 'int'), 12);
  assert.equal(p('12.5', 'int'), 12);
  assert.equal(p(' 7 ', 'int'), 7);
  assert.equal(p('12.5', 'float'), 12.5);
  assert.equal(p('abc', 'string'), 'abc');

  // A non-numeric segment is a TypeError in PHP 8 (a 500), not a silent 0.
  for (const bad of ['abc', '12abc', '']) {
    assert.throws(() => p(bad, 'int'), TypeError, 'int(' + JSON.stringify(bad) + ')');
    assert.throws(() => p(bad, 'float'), TypeError, 'float(' + JSON.stringify(bad) + ')');
  }
  // A missing segment takes the default when there is one; with no default the
  // call has too few arguments in PHP (see the dedicated test below).
  assert.equal(rt.param({}, 'n', 'int', true, 5), 5);
});

test('rt.param treats a null segment as absent (Laravel drops null params)', () => {
  const rt = buildRt({}, { strict: false });
  // Laravel's dispatch drops null route params first (Route::parametersWithoutNulls()),
  // so a null value behaves exactly like a missing segment: the default when
  // there is one, otherwise too few arguments. There is no `allowsNull()` splice
  // (auditor note #51).
  assert.equal(rt.param({ n: null }, 'n', 'string', true, 'd'), 'd');
  assert.throws(() => rt.param({ n: null }, 'n', 'string', false, null), TypeError);
  assert.throws(() => rt.param({ n: null }, 'n', 'int', false, null), TypeError);
  // A missing segment (not null) still takes the default.
  assert.equal(rt.param({}, 'n', 'int', true, 7), 7);
});

test('rt.param re-splices an absent parameter as PHP does: default, then a loud error', () => {
  const rt = buildRt({}, { strict: false });
  // The route carries no value for the parameter: Laravel's parameter binding
  // (RouteDependencyResolverTrait::resolveMethodDependencies) splices a default
  // only when the parameter has one - otherwise the call has too few arguments.
  // Probed: `/v/{a}/{b?}` + `req(string $a, string $b)` on `/v/A` answers 500
  // (ArgumentCountError) - the compiled rung answered a 200 with $b = null
  // before this guard (shadow harness, 500-vs-200).
  assert.throws(() => rt.param({}, 'b', 'string', false, null), TypeError);
  assert.throws(() => rt.param({}, 'b', 'mixed', false, null), TypeError);
  assert.throws(() => rt.param({}, 'b', 'int', false, null), TypeError);
  // A default wins over the error.
  assert.equal(rt.param({}, 'b', 'string', true, 'x'), 'x');
});

test('the `instanceof` refusal names the Blade component gap, not a bare operator', () => {
  // Laravel's Blade compiler writes this for every `<x-...>` component
  // (Illuminate\View\Compilers\Concerns\CompilesComponents::compileClassComponentOpening):
  //   $component = <Class>::resolve(<data> + (isset($attributes) && $attributes
  //     instanceof Illuminate\View\ComponentAttributeBag ? $attributes->all() : []));
  // The operator is NOT compiled (the runtime has no general class inheritance),
  // so the build must refuse - but the message has to name the real cause:
  // a reader who sees "unsupported operator instanceof" cannot tell that a
  // component is what failed. COMPILED.md/README list `<x-...>` as port-required.
  const { errors } = transpile(
    '<?php $x = isset($attributes) && $attributes instanceof Illuminate\\View\\ComponentAttributeBag;'
  );
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].code, 'LW002');
  assert.match(errors[0].message, /`instanceof`/);
  assert.match(errors[0].message, /<x-\.\.\.>/);
  assert.match(errors[0].hint, /port/);
});

test('rt-blade: @method writes the hidden _method input, byte-exact', () => {
  // Illuminate\View\Compilers\Concerns\CompilesMethods? The Blade compiler turns
  // `@method('PUT')` into `<?php echo method_field('PUT'); ?>`, and
  // Illuminate\Foundation\helpers.php:594 concatenates the verb without e().
  for (const verb of ['PUT', 'PATCH', 'DELETE']) {
    const php = "<?php echo method_field('" + verb + "'); ?>";
    const { code, errors } = transpile(php, { view: true });
    assert.equal(errors.length, 0, JSON.stringify(errors));
    const inner = code.replace(/^export default function main\(rt\)\s*\{\n?/, '').replace(/\n\}\n?$/, '');
    const rt = buildRt({}, { strict: false, data: {} });
    new Function('rt', inner)(rt);
    assert.equal(rt.__output, '<input type="hidden" name="_method" value="' + verb + '">', verb);
  }
});

test('rt-blade: unset($a, $b) clears the variables for isset/??', () => {
  // The compiled @error block ends with `unset($__errorArgs, $__bag)`
  // (Illuminate\View\Compilers\Concerns\CompilesErrors.php:52), so a template
  // with @error reaches the transpiler's unset statement.
  const php =
    "<?php $a = 1; $b = 2; unset($a, $b); echo e(isset($a) ? 'yes' : 'no'); echo e($a ?? 'd'); ?>";
  assert.equal(runViewCtx(php), 'nod');
});

test('rt-blade: unset() of an array element refuses with LW002', () => {
  const { code, errors } = transpile('<?php unset($a[0]); ?>', { view: true });
  assert.equal(code, null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'LW002');
  assert.match(errors[0].message, /unset\(\) of an array element or a property is not compiled/);
});

function runViewCtx(php) {
  const { code, errors } = transpile(php, { view: true });
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const inner = code.replace(/^export default function main\(rt\)\s*\{\n?/, '').replace(/\n\}\n?$/, '');
  const rt = buildRt({}, { strict: false, data: {} });
  new Function('rt', inner)(rt);
  return rt.__output;
}

test('rt-blade: session(key) reads the KEY, not the store object', () => {
  // Laravel's `session('status')` helper is `session()->get('status')`; a view
  // that emitted `rt.session("status")` got the store object instead (truthy,
  // and `{{ }}` printed "Object").
  const { code, errors } = transpile("<?php echo e(session('status')); ?>", { view: true });
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.match(code, /rt\.session\(\)\.get\("status"\)/);
});
function loadAsyncView(code) {
  return new Function(code.replace(/^export default /, 'return '))();
}

function authManager(loggedIn) {
  const user = async () => (loggedIn ? { id: 1, name: 'Ana' } : null);
  const guard = {
    check: async () => loggedIn,
    guest: async () => !loggedIn,
    user,
  };
  return {
    check: async () => loggedIn,
    guest: async () => !loggedIn,
    user,
    guard: () => guard,
  };
}

test('rt-blade: @auth/@guest and auth()->check() are awaited (guest fails closed)', async () => {
  const blade = [
    '@auth',
    '<p>AUTH-ONLY</p>',
    '@endauth',
    '@guest',
    '<p>GUEST-ONLY</p>',
    '@endguest',
    '@if (auth()->check())',
    '<p>CHECK-YES</p>',
    '@else',
    '<p>CHECK-NO</p>',
    '@endif',
    '@auth',
    '<p>{{ auth()->user()->name }}</p>',
    '@endauth',
  ].join('\n');
  const php = compileBlade(blade);
  const { code, errors } = transpile(php, { view: true });
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.match(code, /export default async function main\(rt\)/);
  assert.match(code, /await rt\.auth\(\)\.guard\(\)\.check\(\)/);
  assert.match(code, /await rt\.auth\(\)\.guard\(\)\.guest\(\)/);
  assert.match(code, /await rt\.auth\(\)\.check\(\)/);
  assert.match(code, /await rt\.auth\(\)\.user\(\)/);
  const main = loadAsyncView(code);

  const guestRt = buildRt({}, { strict: false, data: {}, http: { auth: authManager(false) } });
  await main(guestRt);
  assert.match(guestRt.__output, /GUEST-ONLY/);
  assert.match(guestRt.__output, /CHECK-NO/);
  assert.doesNotMatch(guestRt.__output, /AUTH-ONLY|CHECK-YES|Ana/);

  const userRt = buildRt({}, { strict: false, data: {}, http: { auth: authManager(true) } });
  await main(userRt);
  assert.match(userRt.__output, /AUTH-ONLY/);
  assert.match(userRt.__output, /CHECK-YES/);
  assert.match(userRt.__output, /<p>Ana<\/p>/);
  assert.doesNotMatch(userRt.__output, /GUEST-ONLY|CHECK-NO/);
});

test('rt-blade: an unresolved Promise is refused by truthy() and e()', () => {
  const rt = buildRt({}, { strict: false, data: {} });
  assert.throws(() => rt.truthy(Promise.resolve(true)), /unresolved promise/);
  assert.throws(() => rt.truthy(Promise.resolve(false)), /unresolved promise/);
  assert.throws(() => rt.e(Promise.resolve('Ana')), /unresolved promise/);
});

test('rt-blade: a view property read resolves declared relations ({{ $post->user->name }})', async () => {
  const { code, errors } = transpile('<?php echo e($post->user->name); ?>', { view: true });
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.match(code, /rt\.viewProp\(v_post, "user"\)/);
  assert.match(code, /rt\.viewProp\(\(await rt\.viewProp\(v_post, "user"\)\), "name"\)/);
  const { Model } = await import('../../kernel/model.mjs');
  class User extends Model {}
  User.relations = {};
  class Post extends Model {}
  Post.relations = { user: { type: 'belongsTo', model: User, foreignKey: 'user_id', ownerKey: 'id' } };
  const post = new Post({ id: 1, user_id: 7 });
  post.related = async (db, name) => {
    assert.equal(name, 'user');
    return new User({ id: 7, name: 'Ana' });
  };
  const rt = buildRt({}, { strict: false, db: {}, data: { post } });
  await loadAsyncView(code)(rt);
  assert.equal(rt.__output, 'Ana');
});
