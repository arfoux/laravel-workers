#!/usr/bin/env node
// kernel/tests/mail.test.mjs — the kernel mailer's edge boundary.
//
// The edge sends what Laravel sends for a compiled mailable, and it REFUSES what
// it cannot send faithfully: Laravel's `Mail::raw()`/`Mail::html()` build the
// message themselves, and `Mail::queue()`/`Mail::later()` need a queue consumer
// the Worker does not have. Both fail loud here AND the build refuses the call
// before the code runs (compiler/src/transpiler.mjs + ADAPTER_REFUSED), so no
// route can send a mail that lost its body or a mail that never leaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMailer } from '../mail.mjs';
import { Mailable } from '../mailable.mjs';
import { ADAPTER_ASYNC, ADAPTER_REFUSED } from '../service-adapters.mjs';

test('Mail::raw()/Mail::html() fail loud instead of sending half a message', () => {
  const mail = createMailer({ transport: 'log', from: 'app@example.com' });
  for (const method of ['raw', 'html']) {
    assert.throws(
      () => mail[method]('x', () => {}),
      new RegExp('Mail::' + method + '\\(\\) is not supported at the edge'),
      method + ' must refuse the call'
    );
  }
  assert.equal(mail.outbox.length, 0, 'nothing may reach the outbox');
});

test('Mail::queue()/Mail::later() fail loud — the Worker has no queue consumer', () => {
  const mail = createMailer({ transport: 'log' });
  for (const call of [
    () => mail.queue({}),
    () => mail.later(1, {}),
    () => mail.to('a@example.com').queue({}),
  ]) {
    assert.throws(call, /the Worker has no queue consumer|no queue consumer/);
  }
  assert.equal(mail.outbox.length, 0, 'nothing may reach the outbox');
});

test('the supported path still sends: Mail::to($u)->send(payload)', async () => {
  const mail = createMailer({ transport: 'log', from: 'app@example.com' });
  const res = await mail.to('u@example.com').send({ subject: 'S', html: '<b>x</b>' });
  assert.deepEqual(res, { id: 'log-1' });
  assert.deepEqual(mail.outbox[0], {
    from: 'app@example.com',
    to: 'u@example.com',
    cc: [],
    bcc: [],
    replyTo: [],
    subject: 'S',
    html: '<b>x</b>',
    text: null,
  });
});

test('a pending subject() overrides the mailable payload subject', async () => {
  const mail = createMailer({ transport: 'log', from: 'app@example.com' });
  await mail.to('u@example.com').subject('Pending subject').send({ subject: 'Mailable subject', html: '<p>x</p>' });
  assert.equal(mail.outbox[0].subject, 'Pending subject');
  // No pending subject -> the payload keeps its own.
  await mail.to('u@example.com').send({ subject: 'Mailable subject', html: '<p>x</p>' });
  assert.equal(mail.outbox[1].subject, 'Mailable subject');
});

test('the transports: log keeps the outbox, noop sends nothing, resend POSTs the API body', async () => {
  const logged = createMailer({ transport: 'log', from: 'app@example.com' });
  assert.deepEqual(await logged.to('u@example.com').send({ subject: 'S', html: '<b>x</b>' }), { id: 'log-1' });
  assert.equal(logged.outbox.length, 1);

  const noop = createMailer({ transport: 'noop', from: 'app@example.com' });
  assert.deepEqual(await noop.to('u@example.com').send({ subject: 'S', html: '<b>x</b>' }), { id: 'noop' });
  assert.equal(noop.outbox.length, 0, 'noop must not journal a sent message');

  const calls = [];
  const resend = createMailer({
    transport: 'resend',
    key: 'rk_test',
    from: 'app@example.com',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 're_123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const sent = await resend
    .to('u@example.com')
    .cc('c@example.com')
    .bcc('b@example.com')
    .replyTo('r@example.com')
    .send({ subject: 'S', html: '<p>x</p>', text: 'x' });
  assert.deepEqual(sent, { id: 're_123' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer rk_test');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.headers['User-Agent'], 'laravel-workers (Cloudflare Workers)');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    from: 'app@example.com',
    to: ['u@example.com'],
    subject: 'S',
    cc: ['c@example.com'],
    bcc: ['b@example.com'],
    reply_to: ['r@example.com'],
    html: '<p>x</p>',
    text: 'x',
  });

  // A text-only payload carries text and omits the absent html field.
  await resend.to('v@example.com').send({ subject: 'Plain', text: 'only' });
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    from: 'app@example.com',
    to: ['v@example.com'],
    subject: 'Plain',
    text: 'only',
  });
});

test('an unknown mail.default transport throws at send time, not at boot', async () => {
  const mail = createMailer({ transport: 'smtp' });
  assert.equal(mail.transport, 'smtp', 'createMailer must configure the transport without sending');
  await assert.rejects(
    () => mail.to('u@example.com').send({ subject: 'S', html: '<b>x</b>' }),
    /unknown transport smtp/
  );
  await assert.rejects(
    () => mail.send({ to: 'u@example.com', subject: 'S', html: '<b>x</b>' }),
    /unknown transport smtp/
  );
  assert.equal(mail.outbox.length, 0);
});

test('the mailer rejects a view-name message at request time', async () => {
  const mail = createMailer({ transport: 'log' });
  await assert.rejects(() => mail.send('emails.welcome'), /not a payload/);
  await assert.rejects(() => mail.to('u@example.com').send('emails.welcome'), /not a payload/);
  assert.equal(mail.outbox.length, 0);
});

test('buildViewData(): a public property beats with() data (Laravel parity)', async () => {
  class ProbeMail extends Mailable {}
  const mailable = new ProbeMail();
  mailable.foo = 'public-prop';
  mailable.view('mail.tpl');
  mailable.with({ foo: 'with-data' });
  const seen = [];
  await mailable.__lwMail({
    view: (name, data) => {
      seen.push({ name, foo: data.foo });
      return { body: 'x' };
    },
  });
  assert.equal(seen.length, 1, 'the view must render once');
  assert.equal(
    seen[0].foo,
    'public-prop',
    "Illuminate\\Mail\\Mailable::buildViewData() overwrites $this->viewData with the public properties"
  );
});

test('ADAPTER_ASYNC and ADAPTER_REFUSED agree with the kernel mailer', () => {
  const mail = createMailer({ transport: 'log' });
  for (const method of ADAPTER_ASYNC.mail) {
    assert.equal(typeof mail[method], 'function', method + ' must exist on the mailer');
  }
  for (const method of ADAPTER_REFUSED.mail) {
    assert.equal(typeof mail[method], 'function', method + ' must exist so it can fail loud');
    assert.ok(!ADAPTER_ASYNC.mail.has(method), method + ' cannot be awaited AND refused');
  }
});
