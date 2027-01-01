// compiler/bin/controller.mjs — CLI for controller extraction/transpilation.
//
// Usage:
//   node controller.mjs extract --file app/Http/Controllers/PostController.php --method show [--out meta.json] [--installed <json|file>]
//   node controller.mjs extract --batch jobs.json [--installed <json|file>]
//   node controller.mjs emit    --file app/Http/Controllers/PostController.php --method show --meta meta.json --out dist/src/controllers/posts-show.mjs [--installed <json|file>]
//
// `--installed` carries the app's installed Composer package set (a JSON
// descriptor `{packages:[...], source, metadata}` from
// compiler/package-bindings.mjs readInstalledPackages(), an array, or a path
// to such a JSON file). The build passes it to both extract and emit; without
// it the CLI keeps the historical unguarded package-binding behavior.
//
// extract prints {ok, fqcn, namespace, className, method, params, classes, views} on
// stdout (or writes it with --out). --batch reads [{file, method}, ...] and writes
// one JSON array; a failed job carries its own `errors` array so the caller can
// report every controller without N Node processes.
// emit writes the handler module atomically on success. Single-mode commands
// exit non-zero with a JSON error array [{code,message,line,column,hint}] on
// stderr when the controller/method is outside the supported subset.
import fs from 'node:fs';
import path from 'node:path';
import { extractController, emitController } from '../src/controller.mjs';

const USAGE =
  'usage: controller.mjs extract --file <controller.php> --method <name> [--out <file>] [--installed <json|file>] | ' +
  'extract --batch <jobs.json> [--installed <json|file>] | ' +
  'emit --file <controller.php> --method <name> --meta <meta.json> --out <file> [--installed <json|file>]';

function fail(errors) {
  process.stderr.write(JSON.stringify(errors));
  process.exit(1);
}

function usageError(message) {
  fail([{ code: 'LW004', message: message + ' — ' + USAGE, line: 0, column: 0, hint: '' }]);
}

// Resolve a path against cwd, require it to exist, and parse it as JSON — the
// batch file and the emit meta file both go through this, so the "not found" /
// "invalid JSON" usage errors cannot drift between them. `label` is the bare
// noun ("batch" / "meta") the two messages are built from.
function readJsonFile(p, label) {
  const abs = path.resolve(process.cwd(), p);
  if (!fs.existsSync(abs)) usageError(label + ' file not found: ' + abs);
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    usageError('invalid ' + label + ' JSON: ' + (e.message || String(e)));
  }
}

function extractPayload(info) {
  return {
    ok: true,
    fqcn: info.fqcn,
    namespace: info.namespace,
    className: info.className,
    method: info.method,
    params: info.params,
    classes: info.classes,
    // The classes the body instantiates (`new OrderMail()`).
    newClasses: info.newClasses,
    constants: info.constants,
    views: info.views,
    // A paginator in the method + the kinds of the data the views receive.
    usesPaginator: info.usesPaginator,
    // A mail in the method: the build compiles the mailable's view.
    usesMail: info.usesMail,
    viewDataKinds: info.viewDataKinds,
  };
}

function batchFailure(index, file, method, errors) {
  return { ok: false, index, file, method, errors };
}

// Parse `--installed`: either inline JSON or a path to a JSON file. Returns
// undefined when the flag was not supplied (legacy behavior).
function parseInstalledOption(spec) {
  if (spec === null || spec === undefined || spec === '') return undefined;
  const trimmed = String(spec).trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      usageError('invalid --installed JSON: ' + (e.message || String(e)));
    }
  }
  return readJsonFile(trimmed, 'installed');
}

function runBatch(batchPath, installedOption) {
  const jobs = readJsonFile(batchPath, 'batch');
  if (!Array.isArray(jobs)) usageError('batch JSON must be an array of {file, method}');
  const results = jobs.map((job, index) => {
    const file = job && job.file ? String(job.file) : '';
    const method = job && job.method ? String(job.method) : '';
    if (!file || !method) {
      return batchFailure(index, file, method, [
        { code: 'LW004', message: 'batch job needs file and method — ' + USAGE, line: 0, column: 0, hint: '' },
      ]);
    }
    const absFile = path.resolve(process.cwd(), file);
    if (!fs.existsSync(absFile)) {
      return batchFailure(index, file, method, [
        { code: 'LW004', message: 'file not found: ' + absFile, line: 0, column: 0, hint: '' },
      ]);
    }
    try {
      const jobInstalled =
        job && Object.prototype.hasOwnProperty.call(job, 'installedPackages')
          ? job.installedPackages
          : job && Object.prototype.hasOwnProperty.call(job, 'installed')
            ? job.installed
            : installedOption;
      const info = extractController(
        fs.readFileSync(absFile, 'utf8'),
        method,
        jobInstalled !== undefined ? { installed: jobInstalled } : undefined
      );
      if (!info.ok) return batchFailure(index, file, method, info.errors);
      return { index, file, method, ...extractPayload(info) };
    } catch (e) {
      const errors = Array.isArray(e && e.errors)
        ? e.errors
        : [{ code: 'LW004', message: String((e && e.message) || e), line: 0, column: 0, hint: '' }];
      return batchFailure(index, file, method, errors);
    }
  });
  // A batch is a report, not an all-or-nothing command: the caller needs the
  // successful controllers even when one job is outside the supported subset.
  process.stdout.write(JSON.stringify(results));
}

const args = process.argv.slice(2);
let cmd = null;
let file = null;
let method = null;
let metaPath = null;
let outPath = null;
let batchPath = null;
let installedSpec = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === 'extract' || a === 'emit') cmd = a;
  else if (a === '--file') file = args[++i];
  else if (a === '--method') method = args[++i];
  else if (a === '--meta') metaPath = args[++i];
  else if (a === '--out') outPath = args[++i];
  else if (a === '--batch') batchPath = args[++i];
  else if (a === '--installed') installedSpec = args[++i];
  else usageError('unexpected argument ' + JSON.stringify(a));
}
if (!cmd) usageError('missing command (extract|emit)');
const installedOption = parseInstalledOption(installedSpec);

if (cmd === 'extract' && batchPath) {
  runBatch(batchPath, installedOption);
} else {
  if (!file) usageError('missing --file');
  if (!method) usageError('missing --method');
  const absFile = path.resolve(process.cwd(), file);
  if (!fs.existsSync(absFile)) usageError('file not found: ' + absFile);
  if (!fs.statSync(absFile).isFile()) usageError('not a file: ' + absFile);
  const source = fs.readFileSync(absFile, 'utf8');

  if (cmd === 'extract') {
    const info = extractController(source, method, installedOption !== undefined ? { installed: installedOption } : undefined);
    if (!info.ok) fail(info.errors);
    const text = JSON.stringify(extractPayload(info));
    if (outPath) fs.writeFileSync(path.resolve(process.cwd(), outPath), text);
    else process.stdout.write(text);
  } else {
    if (!metaPath) usageError('emit requires --meta <file.json>');
    if (!outPath) usageError('emit requires --out <file.mjs>');
    let meta = readJsonFile(metaPath, 'meta');
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) usageError('meta JSON must be a non-null object: ' + metaPath);
    // The flag takes the slot only when the meta file itself did not carry the
    // installed set, so a direct/meta-provided value stays authoritative.
    if (installedOption !== undefined && meta.installedPackages === undefined && meta.installed === undefined) {
      meta = { ...meta, installedPackages: installedOption };
    }
    const res = emitController(source, method, meta);
    if (res.errors.length) fail(res.errors);
    const absOut = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    const tmp = absOut + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, res.code);
    fs.renameSync(tmp, absOut);
  }
}
