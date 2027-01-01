#!/usr/bin/env node
// compiler/tests/rt-mail.test.mjs — the mail construct.
//
// A mailable is a class: the build compiles it (the class compiler + the
// kernel's Mailable base) and the mailer sends the payload Laravel sends -
// the recipients, the subject and the rendered view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRt } from '../runtime/rt-from-context.mjs';
import { createMailer } from '../../kernel/mail.mjs';
import { compileClasses } from '../src/classes.mjs';

function makeRt() {
  const mailer = createMailer({ transport: 'log', from: 'hello@example.com' });
  return {
    rt: buildRt(
      {},
      {
        http: { mail: mailer },
        classes: {
          'App\\Mail\\OrderMail': {
            base: 'mailable',
            ctor: (args, deps) => ({}),
            deps: [],
            methods: {
              build: async function () {
                this.subject('Order shipped');
                this.view('mail.order');
                this.with({ id: 7 });
                return this;
              },
            },
          },
          // A plain-text mailable: Laravel's text() names a VIEW, rendered with
          // the mailable's data (text-only -> html is null).
          'App\\Mail\\TextMail': {
            base: 'mailable',
            ctor: (args, deps) => ({}),
            deps: [],
            methods: {
              build: async function () {
                this.subject('Plain notice');
                this.text('mail.text', { id: 9 });
                return this;
              },
            },
          },
          // Both bodies plus cc/bcc/replyTo on the mailable itself.
          'App\\Mail\\MixedMail': {
            base: 'mailable',
            ctor: (args, deps) => ({}),
            deps: [],
            methods: {
              build: async function () {
                this.subject('Mixed');
                this.view('mail.order');
                this.text('mail.text');
                this.with({ id: 7 });
                this.cc('copy@example.com');
                this.bcc('blind@example.com');
                this.replyTo('reply@example.com');
                return this;
              },
            },
          },
          // The property form (`public $view = 'mail.property';` with the empty
          // constructor `make:mail` scaffolds): the declared fields are on the
          // instance, so the payload finds the view.
          'App\\Mail\\PropertyMail': {
            base: 'mailable',
            ctor: (args, deps) => {
              const __self = {};
              Object.assign(__self, { "view": "mail.property", "subject": "Property subject" });
              return __self;
            },
            deps: [],
            methods: {},
          },
          // Declares the Mailable surface (`public $view`) AND calls the fluent
          // setters: PHP keeps the property and the method apart, JS cannot.
          'App\\Mail\\BothMail': {
            base: 'mailable',
            ctor: (args, deps) => {
              const __self = {};
              Object.assign(__self, { "__view": "mail.declared", "__subject": "Declared subject" });
              return __self;
            },
            deps: [],
            methods: {
              build: async function () {
                this.subject('Fluent subject');
                this.view('mail.order');
                this.with({ id: 7 });
                return this;
              },
            },
          },
          // A mailable with no view at all.
          'App\\Mail\\NoViewMail': {
            base: 'mailable',
            ctor: (args, deps) => ({}),
            deps: [],
            methods: {},
          },
        },
        views: {
          'mail.order': {
            context: {},
            // A compiled view writes into the runtime's output (rt.echo).
            main: (rt) => {
              rt.echo('<p>Order ' + rt.var('id') + '</p>');
            },
          },
          'mail.text': {
            context: {},
            main: (rt) => {
              rt.echo('Plain ' + rt.var('id'));
            },
          },
          'mail.text.named': {
            context: {},
            main: (rt) => {
              rt.echo('Plain ' + rt.var('id') + ' / ' + rt.var('name'));
            },
          },
          'mail.property': {
            context: {},
            main: (rt) => {
              rt.echo('<p>Property</p>');
            },
          },
        },
      }
    ),
    mailer,
  };
}

test('rt-mail: the mailable renders its view and the mailer sends the payload', async () => {
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\OrderMail', []);
  await rt.mail().to('buyer@example.com').send(mailable);
  assert.equal(mailer.outbox.length, 1);
  const sent = mailer.outbox[0];
  assert.equal(sent.to, 'buyer@example.com');
  assert.equal(sent.subject, 'Order shipped');
  // The view is rendered with the mailable's data (Laravel renders the
  // mailable's view too).
  assert.equal(sent.html, '<p>Order 7</p>');
  // Laravel's message has no text body when the mailable has no text view.
  assert.equal(sent.text, null);
});

test('rt-mail: a mailable with no view fails loud (Laravel: "Invalid view.")', async () => {
  // Probed with the vendored Laravel 13: `(new NoViewMail())->render()` throws
  // `InvalidArgumentException: Invalid view.` (Mailable::buildView() answers
  // null, Mailer::render(null) refuses). The edge used to send a mail with a
  // null body - a silent 200 where Laravel answers 500.
  const { rt } = makeRt();
  const mailable = rt.newClass('App\\Mail\\NoViewMail', []);
  await assert.rejects(() => rt.mail().to('buyer@example.com').send(mailable), /Invalid view\./);
});

test('rt-mail: the property form carries the view (a public field, no build())', async () => {
  // `public $view = 'mail.property';` - the class compiler carries the declared
  // public property, so the payload renders it (a mailable scaffolded by
  // `make:mail` has an EMPTY constructor: the property must survive that too).
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\PropertyMail', []);
  await rt.mail().to('buyer@example.com').send(mailable);
  assert.equal(mailer.outbox.length, 1);
  assert.equal(mailer.outbox[0].subject, 'Property subject');
  assert.equal(mailer.outbox[0].html, '<p>Property</p>');
});

test('rt-mail: a mailable may declare $view AND call view() (PHP keeps them apart)', async () => {
  // PHP has separate namespaces for a property and a method, so a mailable
  // that declares `public $view` may still call `$this->view('x')`. JS has one
  // namespace: an own `view` property would shadow Mailable.prototype.view()
  // and the fluent call would throw "view is not a function" (probed). The
  // declared surface lands in the kernel's private fields instead.
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\BothMail', []);
  await rt.mail().to('buyer@example.com').send(mailable);
  assert.equal(mailer.outbox.length, 1);
  // The fluent setter ran and the mail is not empty.
  assert.equal(mailer.outbox[0].subject, 'Fluent subject');
  assert.equal(mailer.outbox[0].html, '<p>Order 7</p>');
});

test('rt-mail: the recipients are the mailable\'s + the pending\'s (Laravel appends them)', async () => {
  // Laravel's PendingMail::send(): the pending's recipients are APPENDED to the
  // mailable's own (Mailable::setAddress() dedupes by address, the last
  // occurrence wins).
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\OrderMail', []);
  mailable.to('owner@example.com');
  await rt.mail().to('buyer@example.com').send(mailable);
  assert.equal(mailer.outbox.length, 1);
  assert.deepEqual(mailer.outbox[0].to, ['owner@example.com', 'buyer@example.com']);
  assert.equal(mailer.outbox[0].subject, 'Order shipped');
  // The from falls back to the app's mail.from (Laravel: the mailable's own
  // ?? the app's config).
  assert.equal(mailer.outbox[0].from, 'hello@example.com');
});

test('rt-mail: a text-only mailable renders its text view (html null) with the text() data', async () => {
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\TextMail', []);
  await rt.mail().to('buyer@example.com').send(mailable);
  const sent = mailer.outbox[0];
  assert.equal(sent.subject, 'Plain notice');
  assert.equal(sent.html, null, 'Laravel buildView() carries only the text view when no html view is set');
  assert.equal(sent.text, 'Plain 9', "text('mail.text', ['id' => 9]) renders the text view with its data");
});

test('rt-mail: view + text + cc/bcc/replyTo render both bodies and merge pending addresses', async () => {
  const { rt, mailer } = makeRt();
  const mailable = rt.newClass('App\\Mail\\MixedMail', []);
  await rt
    .mail()
    .to('buyer@example.com')
    .cc('pending@example.com')
    .bcc('pblind@example.com')
    .replyTo('preply@example.com')
    .send(mailable);
  const sent = mailer.outbox[0];
  assert.equal(sent.subject, 'Mixed');
  assert.equal(sent.html, '<p>Order 7</p>');
  assert.equal(sent.text, 'Plain 7');
  assert.deepEqual(sent.cc, ['copy@example.com', 'pending@example.com']);
  assert.deepEqual(sent.bcc, ['blind@example.com', 'pblind@example.com']);
  assert.deepEqual(sent.replyTo, ['reply@example.com', 'preply@example.com']);
});

test('rt-mail: a compiled mailable compiles fluent view/text/cc/bcc/replyTo and renders public props', async () => {
  const source = `<?php
namespace App\\Mail;

use Illuminate\\Mail\\Mailable;

class OrderMail extends Mailable
{
    public $orderId = 7;
    // A public $text is view data in Laravel (no base Mailable $text); it
    // must not shadow the text() setter on the compiled object.
    public $text = 'public text prop';

    public function build(): self
    {
        return $this->subject('Order shipped')
            ->view('mail.order')
            ->text('mail.text.named', ['name' => 'Ada'])
            ->cc('copy@example.com')
            ->bcc('blind@example.com')
            ->replyTo('reply@example.com');
    }
}
`;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lw-rt-mail-'));
  try {
    const file = path.join(dir, 'OrderMail.php');
    writeFileSync(file, source, 'utf8');
    const res = compileClasses(
      { events: {}, classes: { 'App\\Mail\\OrderMail': { file, kind: 'mailable' } } },
      {
        modelAliases: new Set(),
        modelNotCompiled: new Map(),
        modelClassFqcns: {},
        classes: new Set(['App\\Mail\\OrderMail']),
      }
    );
    assert.deepEqual(res.errors, []);
    const moduleFile = path.join(dir, 'classes.generated.mjs');
    writeFileSync(moduleFile, res.code, 'utf8');
    const mod = await import(pathToFileURL(moduleFile).href);
    const mailer = createMailer({ transport: 'log', from: 'hello@example.com' });
    const rt = buildRt(
      {},
      {
        http: { mail: mailer },
        classes: mod.classes,
        views: {
          'mail.order': {
            context: {},
            main: (r) => {
              r.echo('<p>Order ' + r.var('orderId') + '</p>');
            },
          },
          'mail.text.named': {
            context: {},
            main: (r) => {
              r.echo('Plain ' + r.var('orderId') + ' / ' + r.var('name') + ' / ' + r.var('text'));
            },
          },
        },
      }
    );
    await rt.mail().to('buyer@example.com').send(rt.newClass('App\\Mail\\OrderMail', []));
    const sent = mailer.outbox[0];
    assert.equal(sent.subject, 'Order shipped');
    assert.equal(sent.html, '<p>Order 7</p>', 'the public $orderId property reaches the view data (buildViewData)');
    assert.equal(
      sent.text,
      'Plain 7 / Ada / public text prop',
      'text() compiles, its data reaches the text view, and public $text stays view data'
    );
    assert.deepEqual(sent.cc, ['copy@example.com']);
    assert.deepEqual(sent.bcc, ['blind@example.com']);
    assert.deepEqual(sent.replyTo, ['reply@example.com']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
