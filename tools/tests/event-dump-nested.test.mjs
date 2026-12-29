// tools/tests/event-dump-nested.test.mjs — PSR-4 sub-namespaces under app/.
//
// The build discovers FormRequests, Jobs, Resources, Mailables and Listeners by
// walking the composer `App\` mapping. A class under a sub-namespace
// (`App\Http\Requests\Admin\StorePostRequest` at
// `app/Http/Requests/Admin/StorePostRequest.php`) is valid PSR-4; a flat glob
// missed it, so the build compiled the controller against a FormRequest it
// never dumped and the route answered 500 at request time.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dumpMjs = path.join(pkgDir, 'tools', 'event-dump.mjs');
const dirs = [];

const writePhp = (root, rel, body) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};

const fixture = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lw-evdump-nested-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'composer.json'), JSON.stringify({
    autoload: { 'psr-4': { 'App\\': 'app/' } },
  }));
  writePhp(dir, 'app/Http/Requests/Admin/StorePostRequest.php', [
    '<?php',
    'namespace App\\Http\\Requests\\Admin;',
    'use Illuminate\\Foundation\\Http\\FormRequest;',
    'class StorePostRequest extends FormRequest { }',
    '',
  ].join('\n'));
  writePhp(dir, 'app/Http/Requests/StorePostRequest.php', [
    '<?php',
    'namespace App\\Http\\Requests;',
    'class StorePostRequest extends \\Illuminate\\Foundation\\Http\\FormRequest { }',
    '',
  ].join('\n'));
  writePhp(dir, 'app/Http/Requests/Public/StorePostRequest.php', [
    '<?php',
    'namespace App\\Http\\Requests\\Public;',
    'class StorePostRequest extends \\Illuminate\\Foundation\\Http\\FormRequest { }',
    '',
  ].join('\n'));
  writePhp(dir, 'app/Jobs/Billing/ChargeInvoice.php', [
    '<?php',
    'namespace App\\Jobs\\Billing;',
    'class ChargeInvoice { public function handle() {} }',
    '',
  ].join('\n'));
  writePhp(dir, 'app/Listeners/Audit/RecordLogin.php', [
    '<?php',
    'namespace App\\Listeners\\Audit;',
    'use App\\Events\\LoggedIn;',
    'class RecordLogin { public function handle(LoggedIn $event) {} }',
    '',
  ].join('\n'));
  writePhp(dir, 'app/Events/LoggedIn.php', [
    '<?php',
    'namespace App\\Events;',
    'class LoggedIn { }',
    '',
  ].join('\n'));
  return dir;
};

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test('event-dump discovers PSR-4 sub-namespace classes and keeps equal short names', () => {
  const raw = execFileSync(process.execPath, [dumpMjs, fixture()], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  const out = JSON.parse(raw);
  const classes = out.classes || {};
  assert.equal(classes['App\\Jobs\\Billing\\ChargeInvoice']?.kind, 'job');
  assert.equal(classes['App\\Listeners\\Audit\\RecordLogin']?.kind, 'listener');
  // The listener's handled event is registered as well.
  assert.ok(out.events && out.events['App\\Events\\LoggedIn'], 'listener event auto-discovery should keep App\\Events\\LoggedIn');
  // Same short class name in three namespaces: all three are distinct FQCNs.
  const fqcns = Object.entries(classes)
    .filter(([, c]) => c && c.kind === 'formRequest')
    .map(([fqcn]) => fqcn)
    .sort();
  assert.deepEqual(fqcns, [
    'App\\Http\\Requests\\Admin\\StorePostRequest',
    'App\\Http\\Requests\\Public\\StorePostRequest',
    'App\\Http\\Requests\\StorePostRequest',
  ]);
});
