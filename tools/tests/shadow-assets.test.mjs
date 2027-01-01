// tools/tests/shadow-assets.test.mjs - the shadow harness models the deploy-time
// ASSETS binding. With assets.not_found_handling = "404-page" (the generated
// wrangler.jsonc switch) a missing asset must answer the app's 404.html with
// status 404, not a bare "Not Found"; without the switch it stays a plain 404.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetsBinding, servesCustom404 } from '../../shadow/assets.mjs';

const APP_404 = '<!DOCTYPE html>\n<title>404</title>\n<h1>Not here</h1>\n';

function makeApp(t, { wrangler, toml } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lw-shadow-assets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'dist', 'public'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'public', '404.html'), APP_404);
  writeFileSync(join(dir, 'dist', 'public', 'hello.txt'), 'hello');
  if (wrangler !== undefined) writeFileSync(join(dir, 'wrangler.jsonc'), wrangler);
  if (toml !== undefined) writeFileSync(join(dir, 'wrangler.toml'), toml);
  return dir;
}

test('assets binding serves 404.html with 404 when not_found_handling is 404-page', async (t) => {
  // JSONC comments and trailing commas are legal wrangler.jsonc.
  const dir = makeApp(t, {
    wrangler: '// generated\n{\n  "assets": { "not_found_handling": "404-page" },\n}\n',
  });
  assert.equal(servesCustom404(dir), true);
  const assets = assetsBinding(dir);
  const existing = await assets.fetch(new Request('http://localhost/hello.txt'));
  assert.equal(existing.status, 200);
  assert.equal(await existing.text(), 'hello');
  const missing = await assets.fetch(new Request('http://localhost/no-such-page'));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await missing.text(), APP_404);
});

test('assets binding stays a plain 404 without the 404-page switch', async (t) => {
  const dir = makeApp(t, { wrangler: '{"assets":{"not_found_handling":"none"}}\n' });
  assert.equal(servesCustom404(dir), false);
  const missing = await assetsBinding(dir).fetch(new Request('http://localhost/missing'));
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'Not Found');
});

test('wrangler.toml assets.not_found_handling is honoured too', (t) => {
  const dir = makeApp(t, { toml: '[assets]\nnot_found_handling = "404-page"\n' });
  assert.equal(servesCustom404(dir), true);
});

test('a traversal path never gets the custom 404 page', async (t) => {
  const dir = makeApp(t, { wrangler: '{"assets":{"not_found_handling":"404-page"}}\n' });
  const res = await assetsBinding(dir).fetch(new Request('http://localhost/%2e%2e%2fsecret'));
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'Not Found');
});
