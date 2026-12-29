// tools/snapshot-assets.mjs — the public/ copy policy and its post-copy gate.
//
// Static Assets IS the document root at the edge. PHP source files, dotfiles
// (secrets/env/htaccess) and Vite's dev-only markers must never ship at ANY
// depth: the old top-level-only filter let `public/nested/config.php`,
// `public/sub/.env` and `public/sub/foo.dev.json` through. `.well-known/**`
// is the one dot-directory that is intentionally public metadata (ACME,
// security.txt, apple-app-site-association, ...) and is copied recursively.
//
// Policy is a pure predicate so the copy walker and the post-copy gate cannot
// drift, and tests pin every violation class.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { parseJsonc } from './jsonc.mjs';
import { jsoncValue } from './wrangler-crons.mjs';

export const PUBLIC_IGNORE_REASONS = {
  php: 'PHP source artifacts are never static assets',
  dotfile: 'dotfiles (secrets/config) are never shipped',
  htaccess: '.htaccess is Apache config, not a public asset',
  secret: 'secret/key material is never shipped',
  dev: 'dev-only marker (Vite hot/dev manifest) describes the dev server, not the build',
  symlink: 'symlinks are not followed outside public/',
};

const DEV_MARKER_RE = /^(?:hot(?:\.|$)|fonts-manifest\.dev\.json$|.*\.dev(?:\.[^/]*)?$)/i;
const SECRET_FILE_RE = /^(?:\.env(?:\..*)?|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx))$/i;
const PHP_FILE_RE = /\.php$/i;

/**
 * Decide what to do with one path RELATIVE to `public/`, using `/` separators.
 * `.well-known/**` is allowed (allowing the `.well-known` directory itself),
 * while any other dot segment, PHP file, secret or dev marker is denied at
 * every depth.
 *
 * @param {string} relPath
 * @returns {{ include: boolean, reason?: string }}
 */
export function classifyPublicAsset(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!rel) return { include: true };
  const segments = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) return { include: false, reason: 'path traversal segment is never copied' };
  const basename = segments[segments.length - 1];
  if (basename === '.htaccess' || basename === '.htpasswd') {
    return { include: false, reason: PUBLIC_IGNORE_REASONS.htaccess };
  }
  if (PHP_FILE_RE.test(basename)) return { include: false, reason: PUBLIC_IGNORE_REASONS.php };
  if (DEV_MARKER_RE.test(basename)) return { include: false, reason: PUBLIC_IGNORE_REASONS.dev };
  if (SECRET_FILE_RE.test(basename)) return { include: false, reason: PUBLIC_IGNORE_REASONS.secret };
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.startsWith('.')) continue;
    // .well-known itself (and its metadata) is the intentional dot directory.
    if (seg === '.well-known') continue;
    return { include: false, reason: PUBLIC_IGNORE_REASONS.dotfile };
  }
  return { include: true };
}

/**
 * Copy `appDir/public` into `distDir/public` under the policy above.
 * Logs copied top-level entries AND every ignored entry with its reason so the
 * build log explicitly documents what stayed behind.
 */
export function copyPublicAssets({ appDir, distDir, log = console.log }) {
  const publicDir = join(appDir, 'public');
  const targetRoot = join(distDir, 'public');
  if (!existsSync(publicDir)) return { copied: 0, ignored: [] };
  mkdirSync(targetRoot, { recursive: true });
  let copied = 0;
  const ignored = [];
  const walk = (dir, relBase, topLevel) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        const reason = PUBLIC_IGNORE_REASONS.symlink;
        ignored.push({ path: rel, reason });
        log(`  ignored public/${rel} (${reason})`);
        continue;
      }
      const decision = classifyPublicAsset(rel);
      if (!decision.include) {
        ignored.push({ path: rel, reason: decision.reason });
        log(`  ignored public/${rel} (${decision.reason})`);
        continue;
      }
      if (st.isDirectory()) {
        // A directory itself can be denied (e.g. `.git`); an included directory
        // is created lazily only when it contains a copied file.
        walk(abs, rel, false);
        continue;
      }
      if (!st.isFile()) continue;
      const dest = join(targetRoot, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(abs, dest);
      copied += 1;
      if (topLevel) log(`• copied public/${rel}`);
    }
  };
  walk(publicDir, '', true);
  return { copied, ignored };
}

/**
 * Post-copy gate: re-inspect the emitted dist/public tree and refuse any
 * PHP file or other policy-denied entry that somehow reached it. This is
 * defense in depth for generated files and a future copy-path regression.
 *
 * @throws {Error} listing every violating relative path and reason
 */
export function assertSafePublicTree(publicRoot) {
  if (!existsSync(publicRoot)) return { checked: 0 };
  const violations = [];
  let checked = 0;
  const walk = (dir, relBase) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        violations.push({ path: rel, reason: PUBLIC_IGNORE_REASONS.symlink });
        continue;
      }
      const decision = classifyPublicAsset(rel);
      if (!decision.include) {
        violations.push({ path: rel, reason: decision.reason });
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        checked += 1;
      }
    }
  };
  walk(publicRoot, '');
  if (violations.length) {
    throw new Error(
      'refusing to ship unsafe static asset(s) in dist/public:\n' +
        violations.map((v) => `  - ${v.path}: ${v.reason}`).join('\n')
    );
  }
  return { checked };
}

const skipJsoncTrivia = (text, from) => {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(text.length, i + 2);
      continue;
    }
    return i;
  }
};

/**
 * Make sure a wrangler config invokes the Worker before Static Assets
 * (`assets.run_worker_first: true`). Without it, encoded-traversal paths that
 * match no include rule are handled by the ASSETS layer (307 redirect) and
 * `_routes.json` can be served directly, bypassing the Worker guards.
 *
 * JSONC is edited by source span so comments/trailing commas survive; TOML is
 * edited line-wise inside [assets]. Returns { changed, file }.
 */
export function ensureWorkerFirstAssetsConfig({ appDir, log = () => {} }) {
  const jsonc = join(appDir, 'wrangler.jsonc');
  const toml = join(appDir, 'wrangler.toml');
  if (existsSync(jsonc)) {
    const text = readFileSync(jsonc, 'utf8');
    let root;
    try {
      root = parseJsonc(text);
    } catch (e) {
      throw new Error(`wrangler.jsonc is not valid JSONC: ${e.message}`);
    }
    if (!root || root.type !== 'object') throw new Error('wrangler.jsonc root must be an object');
    const entry = (obj, key) => (obj.entries || []).find((e) => e.key === key) || null;
    const assetsEntry = entry(root, 'assets');
    if (!assetsEntry || !assetsEntry.value || assetsEntry.value.type !== 'object') {
      throw new Error('wrangler.jsonc has no "assets" object; add assets.run_worker_first: true (or remove the file and rebuild to scaffold it)');
    }
    const assetsNode = assetsEntry.value;
    const current = entry(assetsNode, 'run_worker_first');
    if (current && jsoncValue(current.value) === true) {
      return { changed: false, file: jsonc, key: 'run_worker_first' };
    }
    let next;
    if (current) {
      next = text.slice(0, current.value.start) + 'true' + text.slice(current.value.end);
    } else {
      const newline = text.includes('\r\n') ? '\r\n' : '\n';
      if (!assetsNode.entries || !assetsNode.entries.length) {
        const close = assetsNode.end - 1;
        next = text.slice(0, assetsNode.start + 1) + newline + '    "run_worker_first": true' + text.slice(close);
      } else {
        const last = assetsNode.entries[assetsNode.entries.length - 1];
        const lineStart = text.lastIndexOf('\n', last.keyStart) + 1;
        const prefix = text.slice(lineStart, last.keyStart);
        const indent = /^[ \t]*$/.test(prefix) ? prefix : '    ';
        const after = skipJsoncTrivia(text, last.value.end);
        if (text[after] === ',') {
          next =
            text.slice(0, after + 1) +
            newline + indent + '"run_worker_first": true' +
            text.slice(after + 1);
        } else {
          next =
            text.slice(0, last.value.end) +
            ',' + newline + indent + '"run_worker_first": true' +
            text.slice(last.value.end);
        }
      }
    }
    try {
      parseJsonc(next);
    } catch (e) {
      throw new Error(`refusing to write wrangler.jsonc after run_worker_first edit: ${e.message}`);
    }
    writeFileSync(jsonc, next, 'utf8');
    log('  -> wrangler.jsonc: enabled assets.run_worker_first=true (Worker must guard asset paths before ASSETS)');
    return { changed: true, file: jsonc, key: 'run_worker_first' };
  }
  if (existsSync(toml)) {
    const text = readFileSync(toml, 'utf8');
    const lines = text.split(/\r?\n/);
    const header = lines.findIndex((l) => /^\s*\[assets\]\s*(?:#.*)?$/.test(l));
    if (header === -1) {
      const next = `${text.replace(/\s*$/, '')}\n\n[assets]\nrun_worker_first = true\n`;
      writeFileSync(toml, next, 'utf8');
      log('  -> wrangler.toml: enabled assets.run_worker_first=true (Worker must guard asset paths before ASSETS)');
      return { changed: true, file: toml, key: 'run_worker_first' };
    }
    let end = lines.length;
    for (let i = header + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) {
        end = i;
        break;
      }
    }
    const current = lines.findIndex(
      (l, i) => i > header && i < end && /^\s*run_worker_first\s*=\s*(.*?)\s*(?:#.*)?$/.test(l)
    );
    if (current !== -1) {
      const value = /^\s*run_worker_first\s*=\s*([^#]*)/.exec(lines[current])?.[1]?.trim();
      if (value === 'true') return { changed: false, file: toml, key: 'run_worker_first' };
      lines[current] = lines[current].replace(
        /^(\s*run_worker_first\s*=\s*).*$/,
        '$1true'
      );
    } else {
      const indent = /^(\s*)/.exec(lines[header])?.[1] || '';
      lines.splice(header + 1, 0, `${indent}run_worker_first = true`);
    }
    writeFileSync(toml, lines.join(text.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
    log('  -> wrangler.toml: enabled assets.run_worker_first=true (Worker must guard asset paths before ASSETS)');
    return { changed: true, file: toml, key: 'run_worker_first' };
  }
  return { changed: false, file: null, key: 'run_worker_first' };
}

export default {
  PUBLIC_IGNORE_REASONS,
  classifyPublicAsset,
  copyPublicAssets,
  assertSafePublicTree,
  ensureWorkerFirstAssetsConfig,
};
