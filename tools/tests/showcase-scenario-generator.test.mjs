// tools/tests/showcase-scenario-generator.test.mjs - the generated showcase
// scenario must cover the app's GET routes but stay off vendor Livewire route
// registrations: Livewire's /livewire-<hash>/* endpoints are outside the
// toolchain route scan (docs/CLAIM-COVERAGE.md row 56), not app pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const generator = join(pkgDir, 'tools', 'audit', 'make-showcase-scenario.mjs');

test('generator skips Livewire vendor routes and keeps app GET routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-showcase-gen-'));
  try {
    const routesFile = join(dir, 'routes.json');
    const outFile = join(dir, 'scenario.mjs');
    writeFileSync(routesFile, JSON.stringify([
      { method: 'GET|HEAD', uri: '/', action: 'Closure', path: null },
      { method: 'GET|HEAD', uri: 'posts/{post}', action: 'App\\Http\\Controllers\\PostController@show', path: null },
      { method: 'GET|HEAD', uri: 'en/localization', action: 'Closure', path: null },
      {
        method: 'GET|HEAD',
        uri: 'livewire-abc123/livewire.js',
        action: 'Livewire\\Mechanisms\\FrontendAssets\\FrontendAssets@returnJavaScriptAsFile',
        path: null,
      },
      {
        method: 'GET|HEAD',
        uri: 'livewire-abc123/css/{component}.css',
        action: 'Closure',
        path: 'vendor/livewire/livewire/src/Features/SupportCssModules/SupportCssModules.php:16',
      },
      { method: 'POST', uri: 'submit', action: 'Closure', path: null },
    ]));

    const res = spawnSync(process.execPath, [generator, routesFile, outFile], {
      cwd: pkgDir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const scenario = readFileSync(outFile, 'utf8');
    assert.match(scenario, /uri: "\/posts\/1"/);
    assert.match(scenario, /uri: "\/"/);
    assert.match(scenario, /env: \{ LOCALES: 'en,es', DEFAULT_LOCALE: 'en', HIDE_DEFAULT_LOCALE_IN_URL: 'true' \}/);
    assert.match(scenario, /uri: "\/en\/localization", expect: 'diverges', expectPhpStatus: 200, expectJsStatus: 302/);
    assert.doesNotMatch(scenario, /livewire-abc123/i);
    assert.doesNotMatch(scenario, /uri: "\/submit"/);
    assert.match(res.stdout, /8 GET URIs \+ 9 auth\/write steps, 22 annotated divergences/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
