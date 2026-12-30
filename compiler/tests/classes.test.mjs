// compiler/tests/classes.test.mjs — the class compiler (the event listeners).
//
// The listeners are classes: at the edge there is no listener runtime, so
// the build compiles them (the constructor, the methods) and the dispatch
// calls them (Laravel dispatches synchronously).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileClasses, compileOneMethod } from '../src/classes.mjs';
import { emitController } from '../src/controller.mjs';
import { buildRt } from '../runtime/rt-from-context.mjs';
import { createMailer } from '../../kernel/mail.mjs';

// A class file in a temp dir (the compiler reads the app's sources).
function classFile(name, source) {
  const dir = mkdtempSync(join(tmpdir(), 'lw-classes-'));
  const file = join(dir, name + '.php');
  writeFileSync(file, source, 'utf8');
  return file;
}

// The compiled registry as a module (the build writes it to
// dist/src/classes.generated.mjs): the test imports it, so the runtime runs
// the very code the build emits.
async function compiledModule(code) {
  const file = join(mkdtempSync(join(tmpdir(), 'lw-classes-')), 'classes.generated.mjs');
  writeFileSync(file, code, 'utf8');
  return import(pathToFileURL(file).href);
}

const EVENT_SOURCE = `<?php
namespace App\\Events;

class PostPublished
{
    public function __construct(public int $postId, public string $title = 'x')
    {
    }
}
`;

const LISTENER_SOURCE = `<?php
namespace App\\Listeners;

use App\\Events\\PostPublished;

class MarkPostNotified
{
    public function handle(PostPublished $event): void
    {
        $this->seen = $event->postId;
    }
}
`;

const OPTIONS = {
  modelAliases: new Set(),
  modelNotCompiled: new Map(),
  modelClassFqcns: {},
  classes: new Set(['App\\Events\\PostPublished', 'App\\Listeners\\MarkPostNotified']),
};

test('classes: the constructor compiles (the promoted properties)', () => {
  const file = classFile('PostPublished', EVENT_SOURCE);
  const res = compileClasses(
    {
      events: { 'App\\Events\\PostPublished': { file, listeners: [] } },
      classes: { 'App\\Events\\PostPublished': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"postId": \(args\[0\]/);
  assert.match(res.code, /"title": \(args\[1\] === undefined \? "x" : args\[1\]\)/);
});

test('classes: a method compiles (and `$this` is the instance)', () => {
  const file = classFile('MarkPostNotified', LISTENER_SOURCE);
  const res = compileClasses(
    {
      events: { 'App\\Events\\PostPublished': { file: classFile('PostPublished', EVENT_SOURCE), listeners: ['App\\Listeners\\MarkPostNotified'] } },
      classes: { 'App\\Listeners\\MarkPostNotified': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"handle": async function \(rt, v_event\)/);
  assert.match(res.code, /rt\.propSet\(this, "seen"/);
});

test('classes: a constructor with a body compiles (the assignments land on the object)', () => {
  const file = classFile('WithBody', `<?php
namespace App\\Events;
class WithBody
{
    public function __construct(public int $id)
    {
        $this->doubled = $this->id * 2;
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Events\\WithBody': { file, kind: 'event' } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /ctor: function \(args, deps, rt\)/);
  assert.match(res.code, /const __self = \{/);
  assert.match(res.code, /rt\.propSet\(__self, "doubled"/);
  assert.match(res.code, /return __self;/);
});

test('classes: an EMPTY constructor still carries the declared properties (the make:mail shape)', async () => {
  // `php artisan make:mail` scaffolds `public $view = 'mail.order';` plus an
  // EMPTY `__construct() {}`. PHP assigns the declared property before the
  // body runs, so the instance has it - the compiled instance must too (the
  // arrow form held only the PROMOTED properties, so a property-form mailable
  // lost its view and sent a null body).
  const file = classFile('EmptyCtor', `<?php
namespace App\\Mail;
class EmptyCtor
{
    public $view = 'mail.order';
    public $subject = 'Hello';
    public function __construct() {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Mail\\EmptyCtor': { file, kind: 'mailable' } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  const mod = await compiledModule(res.code);
  const instance = mod.classes['App\\Mail\\EmptyCtor'].ctor([], {});
  // A mailable's declared surface lands in the kernel's PRIVATE fields: an own
  // `view` property would shadow Mailable.prototype.view() (PHP keeps the
  // property and the method apart; JS cannot).
  assert.equal(instance.__view, 'mail.order');
  assert.equal(instance.__subject, 'Hello');
  // No plain `view` own property: the prototype's fluent method stays
  // reachable (rt.newClass merges this object onto the kernel's Mailable).
  assert.equal(Object.prototype.hasOwnProperty.call(instance, 'view'), false);
});
test('classes: a negative property default compiles (the unary sign the controller path already folded, #694)', async () => {
  // `public int $retries = -1;` is the `unary` node the controller path and
  // tools/static.mjs already folded. `literalOf` had no `unary` case, so the
  // property could not be inlined and the WHOLE class was refused with LW002 -
  // blocking every route that used it, over a default PHP assigns happily
  // (PHP 8.3.30: `-017` is -15, `-1_000` is -1000).
  const file = classFile('Retrying', `<?php
namespace App\\Mail;
class Retrying
{
    public int $retries = -1;
    public int $tries = 2;
    public function __construct() {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Mail\\Retrying': { file, kind: 'mailable' } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The defaults land as PHP assigns them (`-017` would be -15, `-1_000` -1000);
  // the fold is the point, not the property spelling.
  assert.match(res.code, /"retries": -1/);
  assert.match(res.code, /"tries": 2/);
  const mod = await compiledModule(res.code);
  const instance = mod.classes['App\\Mail\\Retrying'].ctor([], {});
  assert.equal(instance.retries, -1);
  assert.equal(instance.tries, 2);
});

test('classes: a legacy-octal property default is emitted as PHP\'s value, not the raw literal', async () => {
  // PHP 8.3.30: `public int $perm = 0777;` is 511, `= 017` is 15. The raw text
  // was emitted verbatim (`js: String(node.value)`), and `0777` is a LEGACY
  // OCTAL literal in JS: a SyntaxError in an ES module, so the generated
  // classes.generated.mjs could not be imported at all - every request that
  // loads the class registry died while the build stayed green.
  const file = classFile('Perms', `<?php
namespace App\\Mail;
class Perms
{
    public int $perm = 0777;
    public int $oct = 017;
    public int $sep = 1_000;
    public int $hex = 0x1F;
    public function __construct() {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Mail\\Perms': { file, kind: 'mailable' } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  const mod = await compiledModule(res.code);
  const instance = mod.classes['App\\Mail\\Perms'].ctor([], {});
  assert.equal(instance.perm, 511, 'PHP: 0777 is 511');
  assert.equal(instance.oct, 15, 'PHP: 017 is 15');
  assert.equal(instance.sep, 1000, 'PHP 7.4+ ignores the underscore');
  assert.equal(instance.hex, 31);
});

test('classes: a listener that takes a service fails loud', () => {
  const file = classFile('WithService', `<?php
namespace App\\Listeners;
class WithService
{
    public function handle(\\App\\Events\\PostPublished $event, \\Illuminate\\Log\\Logger $log): void
    {
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Listeners\\WithService': { file } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0].message, /cannot inject a service/);
});

test('classes: a listener that injects a service the build does not compile fails loud', () => {
  // The service is not in the dump: the edge cannot build it, so the build
  // stops and names it. It used to compile - the property stayed undefined and
  // the request died at runtime (a 500 the build said nothing about).
  const file = classFile('WithService', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
use App\\Services\\Mailer;
class WithService
{
    public function __construct(private Mailer $mailer)
    {
    }
    public function handle(PostPublished $event): void
    {
        $this->mailer->send($event);
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\WithService'],
        },
      },
      classes: { 'App\\Listeners\\WithService': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0].message, /Mailer/);
  // The class is not compiled: the dispatch would be a silent no-op.
  assert.equal(Object.keys(res.meta).length, 0);
});

test('classes: a listener that calls its own private helper compiles the helper (the compiled body must not call a method that does not exist)', async () => {
  // The helper is the CLASS's own method (Laravel calls it from inside the
  // class), so the edge has to carry it - nothing else does. A helper that is
  // not compiled is a method that does not exist at the edge: the compiled
  // handle() would call it and die with a TypeError at request time, while
  // the build is green.
  const eventFile = classFile('PostPublished', EVENT_SOURCE);
  const file = classFile('MarkPostNotified', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class MarkPostNotified
{
    public function handle(PostPublished $event): string
    {
        return $this->format($event);
    }
    private function format(PostPublished $event): string
    {
        return 'post-' . $event->postId;
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': { file: eventFile, listeners: ['App\\Listeners\\MarkPostNotified'] },
      },
      classes: {
        'App\\Events\\PostPublished': { file: eventFile, kind: 'event' },
        'App\\Listeners\\MarkPostNotified': { file },
      },
    },
    { ...OPTIONS, classes: new Set(['App\\Events\\PostPublished', 'App\\Listeners\\MarkPostNotified']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The private helper is compiled (the registry carries it).
  assert.match(res.code, /"format":/);
  // The compiled handle() calls it.
  assert.match(res.code, /this\.format\(/);
  // The dispatch answers Laravel's value: the helper ran and its answer came
  // back (a promise that leaked in would answer {}).
  const mod = await compiledModule(res.code);
  const rt = buildRt({}, { http: {}, classes: mod.classes, eventListeners: mod.eventListeners });
  const event = rt.newClass('App\\Events\\PostPublished', [7]);
  const answer = await rt.event.dispatch(event);
  assert.deepEqual(answer, ['post-7']);
});

test('classes: a listener that injects a MODEL fails loud with the model\'s reason (a service is another thing)', () => {
  // Laravel's container BUILDS a model (Illuminate\Container\Container:
  // `build()` - a concrete class is instantiable), so the reason must not
  // claim that Laravel cannot resolve it: the edge cannot PROVIDE one (the
  // class is instantiated with no arguments). A service the build does not
  // compile is a different thing - it gets the service's reason.
  const file = classFile('WithModel', `<?php
namespace App\\Listeners;
use App\\Models\\Post;
class WithModel
{
    public function __construct(private Post $post)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Listeners\\WithModel': { file } } },
    { ...OPTIONS, modelClassFqcns: { Post: 'App\\Models\\Post' } }
  );
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0].message, /asks for the model App\\Models\\Post/);
  assert.equal(res.errors[0].code, 'LW002');

  const serviceFile = classFile('WithService', `<?php
namespace App\\Listeners;
use App\\Services\\Mailer;
class WithService
{
    public function __construct(private Mailer $mailer)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
    }
}
`);
  const serviceRes = compileClasses(
    { events: {}, classes: { 'App\\Listeners\\WithService': { file: serviceFile } } },
    { ...OPTIONS, modelClassFqcns: { Post: 'App\\Models\\Post' } }
  );
  assert.equal(serviceRes.errors.length, 1);
  // The service is not a model: the reason must say so.
  assert.match(serviceRes.errors[0].message, /asks for App\\Services\\Mailer/);
  assert.doesNotMatch(serviceRes.errors[0].message, /the model/);
});
test('classes: a listener that injects a compiled service compiles (the edge builds it)', () => {
  const serviceFile = classFile('Mailer', `<?php
namespace App\\Services;
class Mailer
{
    public function send(string $to): void
    {
    }
}
`);
  const file = classFile('WithService', `<?php
namespace App\\Listeners;
use App\\Services\\Mailer;
class WithService
{
    public function __construct(private Mailer $mailer)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\WithService'],
        },
      },
      classes: {
        'App\\Listeners\\WithService': { file },
        'App\\Services\\Mailer': { file: serviceFile },
      },
    },
    {
      ...OPTIONS,
      classes: new Set(['App\\Events\\PostPublished', 'App\\Listeners\\WithService', 'App\\Services\\Mailer']),
    }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The dependency is recorded: the edge builds the service and hands it over.
  assert.match(res.code, /"param":"mailer"/);
  assert.match(res.code, /"kind":"class"/);
  assert.match(res.code, /"type":"App\\\\Services\\\\Mailer"/);
  assert.match(res.code, /deps\["mailer"\]/);
});
test('classes: a listener that injects a framework service compiles (the edge adapter of it)', () => {
  const file = classFile('WithMailer', `<?php
namespace App\\Listeners;
class WithMailer
{
    public function __construct(private \\Illuminate\\Contracts\\Mail\\Mailer $mailer)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\WithMailer'],
        },
      },
      classes: { 'App\\Listeners\\WithMailer': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The mailer is adapted: the edge hands the live one over.
  assert.match(res.code, /"adapter":"mail"/);
  assert.match(res.code, /"type":"Illuminate\\\\Contracts\\\\Mail\\\\Mailer"/);
});

test('classes: a listener whose constructor needs an argument fails loud', () => {
  const file = classFile('NeedsArg', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class NeedsArg
{
    public function __construct(int $tries)
    {
    }
    public function handle(PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\NeedsArg'],
        },
      },
      classes: { 'App\\Listeners\\NeedsArg': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1);
  // Laravel's container cannot resolve a scalar without a default either: it
  // throws a BindingResolutionException - so the reason must not claim that
  // Laravel resolves it.
  assert.match(res.errors[0].message, /BindingResolutionException/);
  assert.equal(res.errors[0].code, 'LW002');
});

test('classes: the event dispatch compiles (and the handler imports the classes)', () => {
  const src = `<?php
namespace App\\Http\\Controllers;
use App\\Events\\PostPublished;
class C {
    public function demo()
    {
        \\Illuminate\\Support\\Facades\\Event::dispatch(new PostPublished(2));
        return response('ok');
    }
}
`;
  const res = emitController(src, 'demo', {
    routeUri: '/x',
    routeParams: [],
    models: [],
    views: [],
    classes: {
      fqcns: ['App\\Events\\PostPublished'],
      aliases: { PostPublished: 'App\\Events\\PostPublished' },
    },
  });
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /rt\.event\.dispatch\(rt\.newClass\("App\\\\Events\\\\PostPublished", \[2\]\)\)/);
  assert.match(res.code, /import \{ classes as LW_CLASSES, eventListeners as LW_EVENT_LISTENERS \}/);
  assert.match(res.code, /eventListeners: LW_EVENT_LISTENERS,/);
});

test('classes: a dispatch of an event *name* fails loud (no class, no listener)', () => {
  const src = `<?php
namespace App\\Http\\Controllers;
class C {
    public function demo()
    {
        \\Illuminate\\Support\\Facades\\Event::dispatch('post.created');
        return response('ok');
    }
}
`;
  const res = emitController(src, 'demo', { routeUri: '/x', routeParams: [], models: [], views: [] });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /compiled event class/);
});

test('classes: a queued listener (ShouldQueue) is not compiled', () => {
  // Laravel pushes a queued listener to the queue (it runs later); the edge has
  // no consumer, so running it inline would be a different behaviour.
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: 'x.php',
          listeners: ['App\\Listeners\\Queued'],
          queued: ['App\\Listeners\\Queued'],
        },
      },
      classes: { 'App\\Listeners\\Queued': { file: 'x.php' } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0].message, /ShouldQueue/);
  assert.equal(Object.keys(res.meta).length, 0);
});

test('classes: the runtime dispatches to the compiled listener (Laravel: synchronous)', async () => {
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Events\\PostPublished': {
        ctor: (args) => ({ postId: args[0] }),
        methods: {},
      },
      'App\\Listeners\\MarkPostNotified': {
        ctor: () => ({}),
        methods: {
          handle: async function (rt2, event) {
            this.seen = event.postId;
            return null;
          },
        },
      },
    },
    eventListeners: {
      'App\\Events\\PostPublished': ['App\\Listeners\\MarkPostNotified'],
    },
  });
  const event = rt.newClass('App\\Events\\PostPublished', [7]);
  assert.equal(event.postId, 7);
  // Laravel's Dispatcher::dispatch() returns the ARRAY of the responses (one
  // per listener, a listener that returns nothing answers null).
  const answer = await rt.event.dispatch(event);
  assert.deepEqual(answer, [null]);
});

test('classes: the dispatch runs every listener (Laravel: only a false answer stops the chain)', async () => {
  // Laravel: dispatch() runs EVERY listener; only dispatchUntil() (the halt
  // flag) stops at the first non-null answer; a listener that answers false
  // breaks the chain and its answer is discarded.
  const seen = [];
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Events\\PostPublished': { ctor: (args) => ({ postId: args[0] }), methods: {} },
      'App\\Listeners\\First': {
        ctor: () => ({}),
        methods: { handle: async function () { seen.push('first'); return 'an answer'; } },
      },
      'App\\Listeners\\Second': {
        ctor: () => ({}),
        methods: { handle: async function () { seen.push('second'); return null; } },
      },
      'App\\Listeners\\Third': {
        ctor: () => ({}),
        methods: { handle: async function () { seen.push('third'); return null; } },
      },
    },
    eventListeners: {
      'App\\Events\\PostPublished': ['App\\Listeners\\First', 'App\\Listeners\\Second', 'App\\Listeners\\Third'],
    },
  });
  const event = rt.newClass('App\\Events\\PostPublished', [1]);
  const answer = await rt.event.dispatch(event);
  // The first listener answers - the second and the third still run.
  assert.deepEqual(seen, ['first', 'second', 'third']);
  assert.deepEqual(answer, ['an answer', null, null]);
});

test('classes: a listener that answers false stops the chain (Laravel)', async () => {
  const seen = [];
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Events\\PostPublished': { ctor: (args) => ({ postId: args[0] }), methods: {} },
      'App\\Listeners\\Stops': {
        ctor: () => ({}),
        methods: { handle: async function () { seen.push('stops'); return false; } },
      },
      'App\\Listeners\\Never': {
        ctor: () => ({}),
        methods: { handle: async function () { seen.push('never'); return null; } },
      },
    },
    eventListeners: {
      'App\\Events\\PostPublished': ['App\\Listeners\\Stops', 'App\\Listeners\\Never'],
    },
  });
  const event = rt.newClass('App\\Events\\PostPublished', [1]);
  const answer = await rt.event.dispatch(event);
  // The false answer stops the chain and is discarded (Laravel breaks before
  // pushing it).
  assert.deepEqual(seen, ['stops']);
  assert.deepEqual(answer, []);
});

test('classes: a circular service dependency fails loud at build time (Laravel names the cycle)', () => {
  // The build knows the whole graph (each compiled class records its deps),
  // so the cycle is named at build time - the runtime guard is the safety
  // net, not the first line of defence.
  const a = classFile('A', `<?php
namespace App\\Services;
use App\\Services\\B;
class A
{
    public function __construct(private B $b)
    {
    }
}
`);
  const b = classFile('B', `<?php
namespace App\\Services;
use App\\Services\\A;
class B
{
    public function __construct(private A $a)
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {},
      classes: { 'App\\Services\\A': { file: a }, 'App\\Services\\B': { file: b } },
    },
    { ...OPTIONS, classes: new Set(['App\\Services\\A', 'App\\Services\\B']) }
  );
  // #363: every member of the cycle is named on its own row, so build.mjs
  // blocks EVERY one of them (the old code reported only the head and left
  // the rest in the registry, where the runtime could never build them).
  assert.equal(res.errors.length, 2, JSON.stringify(res.errors));
  assert.deepEqual(
    res.errors.map((e) => e.class).sort(),
    ['App\\Services\\A', 'App\\Services\\B']
  );
  assert.match(res.errors[0].message, /Circular dependency detected \[App\\Services\\A, App\\Services\\B, App\\Services\\A\]/);
  assert.equal(res.errors[0].code, 'LW002');
  assert.equal(res.errors[1].code, 'LW002');
});

test('classes: the runtime names a circular service dependency (Laravel: circular dependency detected)', async () => {
  // A service that needs a service that needs it back: the edge would recurse
  // forever (a stack overflow with no cause). Laravel names the cycle.
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Services\\A': { ctor: () => ({}), methods: {}, deps: [{ param: 'b', kind: 'class', type: 'App\\Services\\B' }] },
      'App\\Services\\B': { ctor: () => ({}), methods: {}, deps: [{ param: 'a', kind: 'class', type: 'App\\Services\\A' }] },
    },
  });
  assert.throws(
    () => rt.newClass('App\\Services\\A', []),
    /circular dependency detected \[App\\Services\\A -> App\\Services\\B -> App\\Services\\A\]/
  );
});

test('classes: the runtime fails loud on an event without a compiled class', async () => {
  const rt = buildRt({}, { http: {}, classes: {}, eventListeners: {} });
  await assert.rejects(() => rt.event.dispatch({ postId: 1 }), /not an instance of a compiled event class/);
});


test('classes: the runtime hands the live service over (the mailer)', () => {
  // The edge has no container: the worker hands the live service down and the
  // compiled listener gets it.
  const mailer = { send: async () => ({ id: 'x' }) };
  const rt = buildRt({}, {
    http: { mail: mailer },
    classes: {
      'App\\Listeners\\WithMailer': {
        ctor: (args, deps) => ({ mailer: deps.mailer }),
        deps: [{ param: 'mailer', kind: 'adapter', type: 'Illuminate\\Contracts\\Mail\\Mailer', adapter: 'mail' }],
        methods: {},
      },
    },
  });
  const obj = rt.newClass('App\\Listeners\\WithMailer', []);
  assert.equal(obj.mailer, mailer);
});
test('classes: the runtime fails loud when the worker hands down no service', () => {
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Listeners\\WithMailer': {
        ctor: (args, deps) => ({ mailer: deps.mailer }),
        deps: [{ param: 'mailer', kind: 'adapter', type: 'Illuminate\\Contracts\\Mail\\Mailer', adapter: 'mail' }],
        methods: {},
      },
    },
  });
  assert.throws(() => rt.newClass('App\\Listeners\\WithMailer', []), /is not available at the edge/);
});
test('classes: the runtime builds the app service the listener injects', () => {
  const rt = buildRt({}, {
    http: {},
    classes: {
      'App\\Services\\Mailer': { ctor: () => ({ sent: [] }), deps: [], methods: {} },
      'App\\Listeners\\WithService': {
        ctor: (args, deps) => ({ mailer: deps.mailer }),
        deps: [{ param: 'mailer', kind: 'class', type: 'App\\Services\\Mailer' }],
        methods: {},
      },
    },
  });
  const obj = rt.newClass('App\\Listeners\\WithService', []);
  assert.ok(Array.isArray(obj.mailer.sent));
});
test('classes: the queue fails loud at the edge (nothing consumes the binding)', () => {
  const rt = buildRt({}, { http: { queue: { push: async () => ({}) } } });
  assert.throws(() => rt.queue().push('App\\Jobs\\SendInvoice', []), /would never run at the edge/);
});

test('classes: the injected mailer is awaited in the compiled body (a promise must not leak)', () => {
  const mailableFile = classFile('OrderMail', `<?php
namespace App\\Mail;
class OrderMail
{
    public function __construct()
    {
    }
}
`);
  const file = classFile('WithMailer', `<?php
namespace App\\Listeners;
class WithMailer
{
    public function __construct(private \\Illuminate\\Contracts\\Mail\\Mailer $mailer)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
        $this->mailer->send(new \\App\\Mail\\OrderMail());
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\WithMailer'],
        },
      },
      classes: {
        'App\\Listeners\\WithMailer': { file },
        'App\\Mail\\OrderMail': { file: mailableFile },
      },
    },
    { ...OPTIONS, classes: new Set([...OPTIONS.classes, 'App\\Mail\\OrderMail']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /await rt\.prop\(this, "mailer"\)\.send\(/);
});

test('classes: a mailable with a PROTECTED build() compiles (every method of the class is the mailable\'s own)', () => {
  // The class compiler compiles EVERY method of the class (the protected and
  // the private ones too). Laravel's Mailable carries the surface (the
  // subject(), the view(), the with() - Illuminate\Mail\Mailable:36) and the
  // kernel's base carries it at the edge, so the app's own methods are the
  // mailable's own: a mailable with a protected build() has one - without it
  // the payload would be empty.
  const file = classFile('OrderMail', `<?php
namespace App\\Mail;
class OrderMail
{
    public $order;
    protected function build(): self
    {
        $this->subject('Order shipped');
        $this->view('mail.order');
        $this->with(['id' => 7]);
        return $this;
    }
    protected function formatOrder(): string
    {
        return 'order';
    }
}
`);
  const res = compileClasses(
    {
      events: {},
      classes: { 'App\\Mail\\OrderMail': { file, kind: 'mailable' } },
    },
    { ...OPTIONS, classes: new Set(['App\\Mail\\OrderMail']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The protected build() and the protected helper are compiled.
  assert.match(res.code, /"build":/);
  assert.match(res.code, /"formatOrder":/);
});

test('classes: a mailable that calls its own PRIVATE helper compiles the helper (the helper is the mailable\'s own)', async () => {
  // Laravel's Mailable carries the surface (Illuminate\Mail\Mailable:
  // `subject()`, `view()`, `with()`), and the kernel's base carries it at the
  // edge (kernel/mailable.mjs). The app's own methods are the mailable's own:
  // build() and the helpers build() calls. A helper that is not compiled is
  // a method that does not exist at the edge: the compiled build() would call
  // it and die with a TypeError at request time, while the build is green.
  const file = classFile('OrderMail', `<?php
namespace App\\Mail;
class OrderMail
{
    protected function build(): self
    {
        $this->subject('Order ' . $this->formatOrder());
        $this->view('mail.order');
        return $this;
    }
    private function formatOrder(): string
    {
        return 'shipped';
    }
}
`);
  const res = compileClasses(
    {
      events: {},
      classes: { 'App\\Mail\\OrderMail': { file, kind: 'mailable' } },
    },
    { ...OPTIONS, classes: new Set(['App\\Mail\\OrderMail']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The private helper is compiled (the registry carries it).
  assert.match(res.code, /"formatOrder":/);
  // The compiled build() calls it.
  assert.match(res.code, /this\.formatOrder\(/);
  // The compiled mailable runs: the mail that goes out carries the helper's
  // value (Laravel: the subject is the one build() set).
  const mod = await compiledModule(res.code);
  const mailer = createMailer({ transport: 'log', from: 'hello@example.com' });
  const rt = buildRt(
    {},
    {
      http: { mail: mailer },
      classes: mod.classes,
      eventListeners: mod.eventListeners,
      // A mailable with no view throws "Invalid view." (Laravel), so the
      // mailable sets one: the test is about the HELPER, not the view.
      views: { 'mail.order': { context: {}, main: (rt) => rt.echo('<p>Order</p>') } },
    }
  );
  const mail = rt.newClass('App\\Mail\\OrderMail', []);
  await rt.mail().to('buyer@example.com').send(mail);
  assert.equal(mailer.outbox[0].subject, 'Order shipped');
});

test('classes: every class-path refusal carries a code', () => {
  // The invariant: every fail-loud carries a code (the controller path always
  // did; the class path must agree). Each case pins its EXACT code and a
  // message that names the class or the missing service, so a generic reason
  // or a silently compiled class fails this test.
  const cases = [
    {
      name: 'queued listener',
      file: classFile('Queued', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class Queued implements \\Illuminate\\Contracts\\Queue\\ShouldQueue
{
    public function handle(PostPublished $event): void
    {
    }
}
`),
      listener: 'App\\Listeners\\Queued',
      queued: true,
      code: 'LW002',
      message: /the listener App\\Listeners\\Queued is queued \(ShouldQueue\)/,
    },
    {
      name: 'missing service',
      file: classFile('Broken', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
use App\\Services\\MissingService;
class Broken
{
    public function __construct(private MissingService $svc)
    {
    }
    public function handle(PostPublished $event): void
    {
        $this->svc->send($event);
    }
}
`),
      listener: 'App\\Listeners\\Broken',
      code: 'LW002',
      message: /the constructor of App\\Listeners\\Broken asks for App\\Services\\MissingService/,
    },
    {
      // A syntax error has no missing service to name, but the refusal still
      // points at the class whose file failed to parse.
      name: 'parse error',
      file: classFile('Unparsable', `<?php
namespace App\\Listeners;
class Unparsable
{
    public function handle(
}
`),
      listener: 'App\\Listeners\\Unparsable',
      code: 'LW004',
      message: /^parse error: .*syntax error/,
    },
  ];
  for (const c of cases) {
    const res = compileClasses(
      {
        events: {
          'App\\Events\\PostPublished': {
            file: classFile('PostPublished', EVENT_SOURCE),
            listeners: [c.listener],
            queued: c.queued ? [c.listener] : [],
          },
        },
        classes: { [c.listener]: { file: c.file } },
      },
      OPTIONS
    );
    assert.equal(res.errors.length, 1, c.name + ': the construct must fail loud: ' + JSON.stringify(res.errors));
    const [error] = res.errors;
    assert.equal(error.code, c.code, c.name + ': exact refusal code: ' + JSON.stringify(error));
    assert.match(error.message, c.message, c.name + ': message names the reason: ' + JSON.stringify(error));
    assert.equal(error.class, c.listener, c.name + ': refusal names the class: ' + JSON.stringify(error));
  }
});

test('classes: a mailable compiles (the Mailable base + the payload)', () => {
  // The mailable extends Laravel's Mailable: the compiled class gets the
  // kernel's base (the fluent surface + the payload the mailer sends).
  const file = classFile('OrderMail', `<?php
namespace App\\Mail;
class OrderMail
{
    public function build(): self
    {
        $this->subject('Order shipped');
        $this->view('mail.order');
        $this->with(['id' => 7]);
        return $this;
    }
}
`);
  const res = compileClasses(
    {
      events: {},
      classes: { 'App\\Mail\\OrderMail': { file, kind: 'mailable' } },
    },
    { ...OPTIONS, classes: new Set(['App\\Mail\\OrderMail']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The registry says the class has the mailable base.
  assert.match(res.code, /base: "mailable"/);
  // The fluent setters and the payload method are the base's.
  assert.match(res.code, /"build":/);
});

test('classes: a listener that uses a trait fails loud (the trait members are not compiled)', () => {
  const file = classFile('UsesTrait', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
trait Notifies
{
    public function notify(PostPublished $event): void
    {
    }
}
class UsesTrait
{
    use Notifies;
    public function handle(PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\UsesTrait'],
        },
      },
      classes: { 'App\\Listeners\\UsesTrait': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /uses a trait/);
  assert.equal(res.errors[0].code, 'LW002');
});

test('classes: a job that uses Laravel\'s bus traits compiles (the call site answers dispatch())', () => {
  // The canonical job: `use Dispatchable, InteractsWithQueue, Queueable,
  // SerializesModels;`. Their members are answered by the CALL SITE
  // (`Job::dispatch($x)` -> rt.queuePush) or are PHP-serializer-only, so the
  // class must compile - otherwise the cron drain has no handler and the job
  // silently never runs.
  const file = classFile('SendNote', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendNote
{
    use Dispatchable, Queueable, \\Illuminate\\Queue\\InteractsWithQueue, \\Illuminate\\Queue\\SerializesModels;
    public function __construct(public string $note = 'hello') {}
    public function handle(): void
    {
        $this->note = 'ran';
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\SendNote': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\SendNote']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"handle": async function/);
  assert.match(res.code, /"note": \(args\[0\]/);
});

test('classes: a job $tries/$backoff property lands in the compiled queue metadata', () => {
  const file = classFile('RetryJob', `<?php
namespace App\\Jobs;
use Illuminate\\Foundation\\Bus\\Dispatchable;
use Illuminate\\Bus\\Queueable;
class RetryJob
{
    use Dispatchable, Queueable;
    public $tries = 5;
    public $backoff = '10,20';
    public function handle(): void {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\RetryJob': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\RetryJob']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.meta['App\\Jobs\\RetryJob'].tries, 5);
  assert.equal(res.meta['App\\Jobs\\RetryJob'].backoff, '10,20');
  assert.match(res.code, /tries: 5,/);
  assert.match(res.code, /backoff: "10,20",/);
});

test('classes: #[Tries]/#[Backoff] attributes override job properties', () => {
  const file = classFile('AttrRetryJob', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Queue\\Attributes\\Backoff;
use Illuminate\\Queue\\Attributes\\Tries;
#[Tries(7)]
#[Backoff([5, 10])]
class AttrRetryJob
{
    use Queueable;
    public $tries = 2;
    public $backoff = 99;
    public function handle(): void {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\AttrRetryJob': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\AttrRetryJob']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.meta['App\\Jobs\\AttrRetryJob'].tries, 7);
  assert.deepEqual(res.meta['App\\Jobs\\AttrRetryJob'].backoff, [5, 10]);
  assert.match(res.code, /tries: 7,/);
  assert.match(res.code, /backoff: \[5,10\],/);

  const variadic = classFile('VariadicBackoff', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Queue\\Attributes\\Backoff;
#[Backoff(3, 9)]
class VariadicBackoff
{
    use Queueable;
    public function handle(): void {}
}
`);
  const res2 = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\VariadicBackoff': { file: variadic, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\VariadicBackoff']) }
  );
  assert.equal(res2.errors.length, 0, JSON.stringify(res2.errors));
  assert.deepEqual(res2.meta['App\\Jobs\\VariadicBackoff'].backoff, [3, 9]);
});

test('classes: #[Tries]/#[Backoff] resolve through a group use', () => {
  const file = classFile('GroupAttrRetryJob', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Queue\\Attributes\\{Tries, Backoff};
#[Tries(6)]
#[Backoff(2, 4)]
class GroupAttrRetryJob
{
    use Queueable;
    public function handle(): void {}
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\GroupAttrRetryJob': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\GroupAttrRetryJob']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.meta['App\\Jobs\\GroupAttrRetryJob'].tries, 6);
  assert.deepEqual(res.meta['App\\Jobs\\GroupAttrRetryJob'].backoff, [2, 4]);
  assert.match(res.code, /tries: 6,/);
  assert.match(res.code, /backoff: \[2,4\],/);
});

test('classes: constructor-assigned or promoted retry state fails loud', () => {
  const assigned = classFile('CtorRetryJob', `<?php
namespace App\\Jobs;
class CtorRetryJob
{
    public $tries = 2;
    public function __construct()
    {
        $this->tries = 5;
    }
    public function handle(): void {}
}
`);
  const assignedRes = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\CtorRetryJob': { file: assigned, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\CtorRetryJob']) }
  );
  assert.equal(assignedRes.errors.length, 1);
  assert.equal(assignedRes.errors[0].code, 'LW002');
  assert.match(assignedRes.errors[0].message, /assigns \$this->tries at runtime/);

  const promoted = classFile('PromotedRetryJob', `<?php
namespace App\\Jobs;
class PromotedRetryJob
{
    public function __construct(public int $tries = 5) {}
    public function handle(): void {}
}
`);
  const promotedRes = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\PromotedRetryJob': { file: promoted, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\PromotedRetryJob']) }
  );
  assert.equal(promotedRes.errors.length, 1);
  assert.equal(promotedRes.errors[0].code, 'LW002');
  assert.match(promotedRes.errors[0].message, /promotes \$tries in the constructor/);
});

test('classes: a job tries()/backoff() runtime method fails loud (case-insensitive)', () => {
  for (const method of ['tries', 'backoff', 'Tries']) {
    const file = classFile('MethodRetryJob', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
class MethodRetryJob
{
    use Queueable;
    public function ${method}() { return 5; }
    public function handle(): void {}
}
`);
    const res = compileClasses(
      { events: {}, classes: { 'App\\Jobs\\MethodRetryJob': { file, kind: 'job' } } },
      { ...OPTIONS, classes: new Set(['App\\Jobs\\MethodRetryJob']) }
    );
    assert.equal(res.errors.length, 1, method);
    assert.equal(res.errors[0].code, 'LW002');
    assert.match(res.errors[0].message, new RegExp('defines ' + method + '\\(\\)'));
    assert.match(res.errors[0].message, /runtime method is not evaluated at build time/);
  }
});

test('classes: a job retry property with an unusable default fails loud', () => {
  const triesFile = classFile('BadTries', `<?php
namespace App\\Jobs;
class BadTries
{
    public $tries = -1;
    public function handle(): void {}
}
`);
  const triesRes = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\BadTries': { file: triesFile, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\BadTries']) }
  );
  assert.equal(triesRes.errors.length, 1);
  assert.match(triesRes.errors[0].message, /property \$tries .* non-negative integer literal/);

  const backoffFile = classFile('BadBackoff', `<?php
namespace App\\Jobs;
class BadBackoff
{
    public $backoff = ['five'];
    public function handle(): void {}
}
`);
  const backoffRes = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\BadBackoff': { file: backoffFile, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\BadBackoff']) }
  );
  assert.equal(backoffRes.errors.length, 1);
  assert.match(backoffRes.errors[0].message, /property \$backoff .* comma-separated string, or an array of ints/);

  const keyedFile = classFile('BadBackoffKeyed', `<?php
namespace App\\Jobs;
class BadBackoffKeyed
{
    public $backoff = ['first' => 5];
    public function handle(): void {}
}
`);
  const keyedRes = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\BadBackoffKeyed': { file: keyedFile, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\BadBackoffKeyed']) }
  );
  assert.equal(keyedRes.errors.length, 1);
  assert.match(keyedRes.errors[0].message, /property \$backoff .* cannot inline/);
});

test('classes: a class whose own body CALLS a bus trait member fails loud', () => {
  // `$this->release(3)` is Laravel's re-queue: the compiled rung has no such
  // method, so the call would throw at drain time where Laravel re-queues the
  // job (a different behaviour, silently). The build names the member.
  const file = classFile('Releases', `<?php
namespace App\\Jobs;
use Illuminate\\Queue\\InteractsWithQueue;
class Releases
{
    use InteractsWithQueue;
    public function handle(): void
    {
        if ($this->attempts() > 1) { $this->release(3); }
        self::dispatchSync('x');
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\Releases': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\Releases']) }
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /calls attempts\(\), release\(\), dispatchSync\(\)/);
});

test('classes: a class that defines its OWN member with a trait name still compiles', () => {
  // The member scan must not refuse a class over its own method: `release()` is
  // the class's, not the trait's.
  const file = classFile('OwnMember', `<?php
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
class OwnMember
{
    use Queueable;
    public function release(int $delay): void
    {
        $this->delay = $delay;
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\OwnMember': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\OwnMember']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"release": async function/);
});

test('classes: an unknown trait alongside the bus traits is refused (and named alone)', () => {
  const file = classFile('MixedTraits', `<?php
namespace App\\Jobs;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class MixedTraits
{
    use Dispatchable, Notifies;
    public function handle(): void
    {
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Jobs\\MixedTraits': { file, kind: 'job' } } },
    { ...OPTIONS, classes: new Set(['App\\Jobs\\MixedTraits']) }
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /uses a trait \(Notifies\)/);
});

test('classes: a listener that extends another class fails loud (the inherited methods are not compiled)', () => {
  const file = classFile('ChildListener', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class Base
{
    public function handle(PostPublished $event): void
    {
    }
}
class ChildListener extends Base
{
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\ChildListener'],
        },
      },
      classes: { 'App\\Listeners\\ChildListener': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /extends/);
  assert.equal(res.errors[0].code, 'LW002');
});

test('classes: a magic accessor fails loud (a property read would answer null)', () => {
  const file = classFile('Magic', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class Magic
{
    public function __get($name)
    {
        return 'computed';
    }
    public function handle(PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\Magic'],
        },
      },
      classes: { 'App\\Listeners\\Magic': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /magic method __get/);
  assert.equal(res.errors[0].code, 'LW002');
});

test('classes: a constructor that needs an await fails loud (the ctor is sync at the edge)', () => {
  // The runtime calls `entry.ctor(args, deps)` without awaiting it, so an
  // `await` in the constructor body would be a SyntaxError in the generated
  // module - the whole worker would fail to import while the build said OK.
  const file = classFile('Querying', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
use App\\Models\\Post;
class Querying
{
    public function __construct()
    {
        $this->post = Post::find(1);
    }
    public function handle(PostPublished $event): void
    {
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\Querying'],
        },
      },
      classes: { 'App\\Listeners\\Querying': { file } },
    },
    {
      ...OPTIONS,
      modelAliases: new Set(['Post']),
      modelClassFqcns: { Post: 'App\\Models\\Post' },
      classes: new Set(['App\\Events\\PostPublished', 'App\\Listeners\\Querying']),
    }
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /needs an await/);
  assert.equal(res.errors[0].code, 'LW002');
});

test('classes: a constructor that MENTIONS await in a string compiles (only real awaits are refused)', () => {
  // The sync check scans the compiled body for the word `await`. A message or
  // a comment that merely mentions it used to refuse a VALID class with LW002,
  // so the scan skips string literals and comments now.
  const file = classFile('Shouting', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class Shouting
{
    public function __construct()
    {
        // do not await the mailer here - the constructor stays synchronous
        $this->label = 'await pending';
    }
    public function handle(PostPublished $event): void
    {
        echo $this->label;
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\Shouting'],
        },
      },
      classes: { 'App\\Listeners\\Shouting': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /await pending/);
});

test('classes: a declared property keeps its default (the instance carries it)', () => {
  // PHP: `public int $sent = 0;` - the instance starts at 0. A dropped
  // property would answer null (and `null + 1` is 1 - a counter that starts
  // at the wrong value).
  const file = classFile('Counter', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
class Counter
{
    public int $sent = 0;
    public function handle(PostPublished $event): void
    {
        $this->sent = $this->sent + 1;
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\Counter'],
        },
      },
      classes: { 'App\\Listeners\\Counter': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"sent": 0/);
});

test('classes: the injected app service is awaited in the compiled body (the runtime is passed)', () => {
  const serviceFile = classFile('Mailer', `<?php
namespace App\\Services;
class Mailer
{
    public function send($event): void
    {
    }
}
`);
  const file = classFile('WithService', `<?php
namespace App\\Listeners;
use App\\Services\\Mailer;
class WithService
{
    public function __construct(private Mailer $mailer)
    {
    }
    public function handle(\\App\\Events\\PostPublished $event): void
    {
        $this->mailer->send($event);
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\WithService'],
        },
      },
      classes: {
        'App\\Listeners\\WithService': { file },
        'App\\Services\\Mailer': { file: serviceFile },
      },
    },
    {
      ...OPTIONS,
      classes: new Set(['App\\Events\\PostPublished', 'App\\Listeners\\WithService', 'App\\Services\\Mailer']),
    }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The compiled methods take the runtime as their first argument, so the
  // call passes it; and the call is awaited (a rejection must not be
  // swallowed).
  assert.match(res.code, /await rt\.prop\(this, "mailer"\)\.send\(rt, /);
});
test('classes: a listener that pushes to the queue fails loud (the call is refused, nothing would run it)', () => {
  // The refusal holds in a listener too: the compiled class would push the
  // job and nothing would ever run it (a silent no-op).
  const file = classFile('PushesJob', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
use Illuminate\\Support\\Facades\\Queue;
class PushesJob
{
    public function handle(PostPublished $event): void
    {
        Queue::push(\\App\\Jobs\\SendMail::class);
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\PushesJob'],
        },
      },
      classes: { 'App\\Listeners\\PushesJob': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /Queue::push\(\) is not supported/);
  assert.match(res.errors[0].message, /the job would never run at the edge/);
  assert.match(res.errors[0].message, /the worker has no queue handler/);
  // The class path carries the fail-loud code like the controller path.
  assert.equal(res.errors[0].code, 'LW002');
});
test('classes: a listener that uses a tagged cache fails loud (the store has no tags)', () => {
  const file = classFile('TagsCache', `<?php
namespace App\\Listeners;
use App\\Events\\PostPublished;
use Illuminate\\Support\\Facades\\Cache;
class TagsCache
{
    public function handle(PostPublished $event): void
    {
        Cache::tags('a')->put('k', 'v');
    }
}
`);
  const res = compileClasses(
    {
      events: {
        'App\\Events\\PostPublished': {
          file: classFile('PostPublished', EVENT_SOURCE),
          listeners: ['App\\Listeners\\TagsCache'],
        },
      },
      classes: { 'App\\Listeners\\TagsCache': { file } },
    },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /Cache::tags\(\) is not supported/);
  assert.match(res.errors[0].message, /BadMethodCallException/);
});

const FORM_REQUEST_SOURCE = `<?php
namespace App\\Http\\Requests;

use Illuminate\\Foundation\\Http\\FormRequest;

class StorePostRequest extends FormRequest
{
    public function rules(): array
    {
        return ['title' => ['required']];
    }

    public function prepareForValidation(): void
    {
        $this->merge(['title' => trim((string) $this->input('title'))]);
    }
}
`;

test('classes: a FormRequest compiles - the hook is compiled and the base is the kernel\'s', () => {
  // The dump registers the FormRequest class (kind 'formRequest'), the class
  // compiler compiles every method of the class (the hook Laravel runs before
  // the validation), and the base is the kernel's FormRequest - the request
  // surface the hook uses (merge(), input(), all()).
  const file = classFile('StorePostRequest', FORM_REQUEST_SOURCE);
  const dump = {
    events: {},
    classes: {
      'App\\Http\\Requests\\StorePostRequest': { file, kind: 'formRequest', ctor: [] },
    },
  };
  const res = compileClasses(dump, OPTIONS);
  assert.deepEqual(res.errors, [], 'the FormRequest compiles');
  assert.match(res.code, /base: "formRequest"/, 'the base is the kernel\'s FormRequest');
  assert.match(res.code, /prepareForValidation/, 'the hook is compiled');
  assert.match(res.code, /this\.merge\(/, 'the hook writes into the request');
  assert.match(res.code, /this\.input\(/, 'the hook reads the request');
});

const POLICY_REQUEST_SOURCE = `<?php
namespace App\\Http\\Requests;

use App\\Models\\Post;
use Illuminate\\Foundation\\Http\\FormRequest;
use Illuminate\\Support\\Facades\\Gate;

class PolicyRequest extends FormRequest
{
    public function authorize(): bool
    {
        return Gate::allows('create', Post::class);
    }

    public function rules(): array
    {
        return ['title' => ['required']];
    }
}
`;

test('classes: a FormRequest authorize() Gate check compiles with policies and marks usedGate', () => {
  const file = classFile('PolicyRequest', POLICY_REQUEST_SOURCE);
  const dump = {
    events: {},
    classes: {
      'App\\Http\\Requests\\PolicyRequest': { file, kind: 'formRequest', ctor: [] },
    },
  };
  const res = compileClasses(dump, {
    ...OPTIONS,
    modelClassFqcns: { Post: 'App\\Models\\Post' },
    policies: {
      'App\\Models\\Post': {
        policy: 'App\\Policies\\PostPolicy',
        error: null,
        hasMagicCall: false,
        globalBefore: 0,
        globalAfter: 0,
        definedAbilities: [],
        before: null,
        methods: {
          create: { guest: false, params: [{ name: 'user', type: 'App\\Models\\User' }] },
        },
        compileError: null,
      },
    },
  });
  assert.deepEqual(res.errors, [], 'the FormRequest compiles');
  assert.equal(res.meta['App\\Http\\Requests\\PolicyRequest'].usedGate, true);
  assert.match(res.code, /\(await rt\.gate\("create", null, "App\\\\Models\\\\Post", false\)\)/);
});

const UNTYPED_HOOK_REQUEST = `<?php
namespace App\\Http\\Requests;

use Illuminate\\Foundation\\Http\\FormRequest;

class UntypedHookRequest extends FormRequest
{
    public function rules(): array
    {
        return ['title' => ['required']];
    }

    public function withValidator($validator): void
    {
        $validator->after(function ($v) {
            if ($this->input('flag') === 'yes') {
                $v->errors()->add('flag', 'refused');
            }
        });
    }
}
`;

test('classes: the FormRequest hook compiles with NO type hint on either parameter', () => {
  // Laravel's own `form-request` stub writes `withValidator($validator)`
  // untyped - an override may drop the base's hint - and the hook hands the
  // validator to the `after()` callback
  // (`Illuminate/Foundation/Http/FormRequest::withValidator()` names it
  // `Validator $validator`; `Validator::after()` calls the callback with the
  // validator). Both parameters are therefore known by POSITION, and the
  // compiled body must resolve the calls on them. Before those seeds this
  // class failed LW002 and the route injecting it shipped a handler that
  // answered 500 while the build stayed green (audit #891).
  const file = classFile('UntypedHookRequest', UNTYPED_HOOK_REQUEST);
  const res = compileClasses(
    {
      events: {},
      classes: {
        'App\\Http\\Requests\\UntypedHookRequest': { file, kind: 'formRequest', ctor: [] },
      },
    },
    OPTIONS
  );
  assert.deepEqual(res.errors, [], 'the untyped stub form compiles');
  assert.match(res.code, /withValidator/, 'the hook is compiled');
  assert.match(res.code, /\.after\(/, 'the call on the untyped hook parameter is compiled');
  assert.match(res.code, /errors\(\)/, "the callback's untyped parameter resolves to the validator");
});

test('classes: the hook seed is scoped to a FormRequest - a plain class stays loud', () => {
  // The seed names the FIRST parameter of `withValidator` on a FormRequest.
  // A class that is not one keeps failing loud: guessing the value would make
  // the compiled rung answer something Laravel would not have.
  const source = `<?php
namespace App\\Support;

class NotARequest
{
    public function withValidator($validator): void
    {
        $validator->after(function ($v) {
            $v->errors()->add('flag', 'refused');
        });
    }
}
`;
  const file = classFile('NotARequest', source);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Support\\NotARequest': { file, kind: 'class', ctor: [] } } },
    OPTIONS
  );
  assert.equal(res.errors.length, 1, JSON.stringify(res.errors));
  assert.match(res.errors[0].message, /not compiled/);
});

test('emit: the controller runs the FormRequest hook before the validation (awaited, with the runtime)', () => {
  // The compiled class methods are `async function (rt, ...)` - the caller
  // passes the runtime, so the call must pass it - and the promise must be
  // awaited, and the hook must run BEFORE the validation (Laravel's order:
  // ValidatesWhenResolvedTrait::validateResolved). The shadow cannot cover
  // this in the repo (the fixture app lives in %TEMP%), so this is the guard.
  const src = `<?php
namespace App\\Http\\Controllers;

use App\\Http\\Requests\\StorePostRequest;

class C
{
    public function store(StorePostRequest $request)
    {
        return $request->input('title');
    }
}
`;
  const code = emitController(src, 'store', {
    routeParams: [],
    models: [],
    views: [],
    formRequests: {
      'App\\Http\\Requests\\StorePostRequest': {
        rules: { title: ['required'] },
        messages: {},
        attributes: {},
        hooks: ['prepareForValidation'],
      },
    },
  });
  assert.deepEqual(code.errors, [], 'the controller compiles');
  // The runtime runs the whole lifecycle on the compiled class's hooks, in
  // Laravel's order (prepareForValidation -> authorize -> withValidator ->
  // after -> the rules -> passedValidation).
  assert.match(
    code.code,
    /await rt\.formRequest\("App\\\\Http\\\\Requests\\\\StorePostRequest", \{[\s\S]*?hooks: \["prepareForValidation"\] \}\);/,
    'the lifecycle runs with the compiled hooks'
  );
  assert.match(
    code.code,
    /rt\.request\(\)\._validatedData = v_validatedData;/,
    'the validated data reaches $request->validated()'
  );
  assert.doesNotMatch(
    code.code,
    /prepareForValidation\(rt\);/,
    'the handler does not call the hook itself - the lifecycle does'
  );
});

// ---- A47: a class-typed constructor parameter with a DEFAULT ----------------
//
// Laravel's Container::resolveClass() TRY-resolves the class and catches the
// BindingResolutionException, falling back to the parameter's default value
// (Illuminate/Container/Container.php). So an interface that the container
// cannot build - or a framework service with no adapter - does NOT stop the
// build when the parameter carries a default: Laravel passes the default. The
// edge used to refuse such a constructor outright.

test('classes: an unresolvable class parameter falls back to its default', () => {
  const file = classFile(
    'WithDefault',
    `<?php
namespace App\\Services;
use Illuminate\\Contracts\\Cache\\Repository;
class WithDefault
{
    public function __construct(private ?Repository $cache = null) {}
    public function hasCache(): bool { return $this->cache !== null; }
}
`
  );
  const res = compileClasses(
    {
      events: {},
      classes: {
        'App\\Services\\WithDefault': {
          file,
          kind: 'service',
          ctor: [{ name: 'cache', kind: 'abstract', type: 'Illuminate\\Contracts\\Cache\\Repository', default: null }],
        },
      },
    },
    { ...OPTIONS, classes: new Set(['App\\Services\\WithDefault']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  // The parameter binds the DEFAULT (null), not a deps[...] lookup.
  assert.match(res.code, /"cache": \(args\[0\] === undefined \? null : args\[0\]\)/);
  assert.doesNotMatch(res.code, /deps\["cache"\]/);
});

test('classes: a class parameter WITHOUT a default still stops the build', () => {
  const file = classFile(
    'NoDefault',
    `<?php
namespace App\\Services;
use Illuminate\\Contracts\\Cache\\Repository;
class NoDefault
{
    public function __construct(private Repository $cache) {}
}
`
  );
  const res = compileClasses(
    {
      events: {},
      classes: {
        'App\\Services\\NoDefault': {
          file,
          kind: 'service',
          ctor: [{ name: 'cache', kind: 'abstract', type: 'Illuminate\\Contracts\\Cache\\Repository' }],
        },
      },
    },
    { ...OPTIONS, classes: new Set(['App\\Services\\NoDefault']) }
  );
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0].message, /interface without a concrete binding/);
});

test('classes: a property with no default is null, but a TYPED one is refused', async () => {
  // PHP initialises an UNTYPED property to null (`public $view;` is
  // `$view = null`), so the compiled field is null too - not `undefined`,
  // which would drop the key from json_encode.
  const untyped = classFile('Untyped', `<?php
namespace App\\Mail;
class Untyped
{
    public $view;
    public function __construct() {}
}
`);
  const res = compileClasses({ events: {}, classes: { 'App\\Mail\\Untyped': { file: untyped, kind: 'mailable' } } }, OPTIONS);
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"__view": null/);

  // A TYPED property with no default is NOT null in PHP: it stays
  // uninitialized and reading it throws ("Typed property X::$sent must not be
  // accessed before initialization"). The compiled rung has no uninitialized
  // state, so it must refuse rather than answer null.
  const typed = classFile('Typed', `<?php
namespace App\\Mail;
class Typed
{
    public int $sent;
    public function __construct() {}
}
`);
  const bad = compileClasses({ events: {}, classes: { 'App\\Mail\\Typed': { file: typed, kind: 'mailable' } } }, OPTIONS);
  assert.equal(bad.errors.length, 1, JSON.stringify(bad.errors));
  assert.equal(bad.errors[0].code, 'LW002');
  assert.match(bad.errors[0].message, /typed property \$sent/);
});

// The EXCEPTION to the refusal above (#682): a typed property the __construct
// ASSIGNS is fine in PHP — the ctor runs before any method reads it, so the
// value is always initialised by the time the method body runs. The compiled
// rung carries it as `undefined` and lets the ctor assignment fill it. Only a
// typed property that is NEVER assigned stays refused (reading it before init
// is the PHP 500). Both sides are pinned so the carry can't silently widen.
test('classes: a TYPED property the ctor assigns is carried, not refused', () => {
  const assigned = classFile('Assigned', `<?php
namespace App\\Mail;
class Assigned
{
    public string $who;
    public function __construct() { $this->who = 'x'; }
    public function who() { return $this->who; }
}
`);
  const ok = compileClasses({ events: {}, classes: { 'App\\Mail\\Assigned': { file: assigned, kind: 'mailable' } } }, OPTIONS);
  assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors));
  // A PHP property and a method may share a name; the compiled object may
  // not. The field lands on a private key and BOTH the ctor assignment and
  // the method read use it, so the prototype method stays callable and the
  // value survives the round trip.
  assert.match(ok.code, /"__who": undefined/);
  assert.match(ok.code, /rt\.propSet\(__self, "__who", "x"\)/);

  // A typed property assigned only CONDITIONALLY is still a read-before-init
  // risk, but a plain always-run ctor assignment is the sound case. A nested /
  // compound assignment target is still collected by the ctor walk.
  const nested = classFile('Nested', `<?php
namespace App\\Mail;
class Nested
{
    public array $bag;
    public function __construct() { if (true) { $this->bag = []; } }
    public function bag() { return $this->bag; }
}
`);
  const okNested = compileClasses({ events: {}, classes: { 'App\\Mail\\Nested': { file: nested, kind: 'mailable' } } }, OPTIONS);
  assert.equal(okNested.errors.length, 0, JSON.stringify(okNested.errors));
});

test('classes: a property and a method with the same PHP name stay distinct', async () => {
  const file = classFile('Clash', `<?php
namespace App\\Support;
class Clash
{
    public $who = 'property';
    public function __construct() { $this->who = 'ctor'; }
    public function who() { return $this->who; }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Support\\Clash': { file } } },
    { ...OPTIONS, classes: new Set(['App\\Support\\Clash']) }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(res.code, /"__who": "property"/);
  assert.match(res.code, /rt\.propSet\(__self, "__who", "ctor"\)/);
  assert.match(res.code, /rt\.prop\(this, "__who"\)/);

  const mod = await compiledModule(res.code);
  const rt = buildRt(null, { classes: mod.classes });
  const instance = rt.newClass('App\\Support\\Clash', []);
  assert.equal(typeof instance.who, 'function');
  assert.equal(await instance.who(rt), 'ctor');
});

test('classes: model relations and the auth user are forwarded to methods and accessors', () => {
  const relations = new Map([
    [
      'App\\Models\\User',
      { posts: { type: 'hasMany', related: 'App\\Models\\Post', foreignKey: 'user_id' } },
    ],
  ]);
  const file = classFile('RelationListener', `<?php
namespace App\\Listeners;
class RelationListener
{
    public function handle(): void
    {
        $this->postCount = auth()->user()->posts()->count();
    }
}
`);
  const res = compileClasses(
    { events: {}, classes: { 'App\\Listeners\\RelationListener': { file } } },
    {
      ...OPTIONS,
      classes: new Set(['App\\Listeners\\RelationListener']),
      modelClassFqcns: {
        User: 'App\\Models\\User',
        'App\\Models\\User': 'App\\Models\\User',
        Post: 'App\\Models\\Post',
      },
      modelNotCompiled: new Map([['App\\Models\\User', ['posts']]]),
      modelRelations: relations,
      authUser: 'App\\Models\\User',
    }
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.match(
    res.code,
    /await rt\.relationQuery\(\(await rt\.auth\(\)\.user\(\)\), "posts"\)\.count\(\)/
  );

  // An accessor runs synchronously; the forwarded metadata must reach the
  // await gate ("needs an await") instead of failing as an unknown method.
  const accessor = classFile('User', `<?php
namespace App\\Models;
class User
{
    public function getPostCountAttribute($value)
    {
        return auth()->user()->posts()->count();
    }
}
`);
  const sync = compileOneMethod('App\\Models\\User', accessor, 'getPostCountAttribute', {
    models: new Set(['App\\Models\\User', 'User', 'App\\Models\\Post']),
    modelClassFqcns: {
      User: 'App\\Models\\User',
      'App\\Models\\User': 'App\\Models\\User',
      Post: 'App\\Models\\Post',
    },
    modelRelations: relations,
    authUser: 'App\\Models\\User',
  });
  assert.match(sync.error || '', /needs an await/);
});
