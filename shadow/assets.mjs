// shadow/assets.mjs - the deploy-time ASSETS binding used by the shadow
// harness. Kept separate from run.mjs so the 404-page behaviour can be tested
// without booting PHP or a compiled app.
//
// `dist/public` is served by path. A port that renders a prerendered page
// (`serveStatic(env, '/masuk/index.html')`) reads it through
// `env.ASSETS.fetch(...)`, exactly like the deployed worker.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseJsonc } from '../tools/jsonc.mjs';
import { jsoncValue, stripTomlComments } from '../tools/wrangler-crons.mjs';

// Does the app's wrangler config ask the ASSETS layer to serve `404.html`?
// Mirrors build.mjs's `servesCustom404` (the deployed behavior the harness is
// modelling): Cloudflare serves the nearest 404.html with a 404 status only
// when assets.not_found_handling is "404-page".
export function servesCustom404(appRoot) {
  const jsonc = path.join(appRoot, 'wrangler.jsonc');
  if (existsSync(jsonc)) {
    try {
      const cfg = jsoncValue(parseJsonc(readFileSync(jsonc, 'utf8')));
      if (cfg && cfg.assets && typeof cfg.assets === 'object' && cfg.assets.not_found_handling === '404-page') {
        return true;
      }
    } catch {
      /* an unparseable wrangler.jsonc is not a config we can rely on */
    }
  }
  const toml = path.join(appRoot, 'wrangler.toml');
  if (existsSync(toml)) {
    try {
      const text = stripTomlComments(readFileSync(toml, 'utf8'));
      const assets = text.split(/^\s*\[assets\]\s*$/m)[1] || '';
      return /^\s*not_found_handling\s*=\s*["']404-page["']/m.test(assets.split(/^\s*\[/m)[0]);
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function assetsBinding(appRoot) {
  const root = path.join(appRoot, 'dist', 'public');
  const notFoundPage = path.join(root, '404.html');
  const serve404Page = servesCustom404(appRoot) && existsSync(notFoundPage);
  return {
    async fetch(request) {
      let rel;
      try {
        rel = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response('Not Found', { status: 404 });
      }
      const file = path.join(root, rel);
      if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
        // Cloudflare's `not_found_handling: "404-page"`: a missing asset answers
        // the app's own 404.html with status 404, not a bare "Not Found".
        if (serve404Page && file.startsWith(root)) {
          return new Response(readFileSync(notFoundPage), {
            status: 404,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }
      return new Response(readFileSync(file), { status: 200 });
    },
  };
}
