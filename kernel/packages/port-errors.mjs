// kernel/packages/port-errors.mjs — the single answer for missing server config.
//
// A port whose required env var is absent cannot serve, and the failure is
// static (the value comes from Worker secrets/vars fixed at deploy time): a
// retry with the same request can never succeed. The HTTP status is therefore
// 500 — not 501 (an unimplemented stub), not 502 (a bad upstream), and not 503
// (which invites the caller/provider to retry a configuration that cannot
// appear).
//
// The body is a machine-readable taxonomy so operators and tests can tell a
// deploy mistake from a crash:
//
//   {
//     "error":   "MOLLIE_API_KEY not configured",   // names env vars, never values
//     "code":    "configuration_error",
//     "missing": ["MOLLIE_API_KEY"]                 // every absent required name
//   }
//
// `error` keeps the "<NAME> not configured" wording the ports already use;
// `code` is the stable classifier; `missing` lists all absent required env vars
// (order preserved, duplicates dropped). A multi-variable guard passes one
// array (e.g. dompdf's PDF_API_KEY + CF_ACCOUNT_ID) so nothing is hidden behind
// whichever check ran first. `extra` merges non-taxonomy fields some envelopes
// already carry (`{ ok: false }` in dompdf/glide); it can never overwrite
// `error`/`code`/`missing`.
//
// Throw sites (`function config(env) { if (!env.X) throw new ConfigurationError(['X']); }`)
// throw `ConfigurationError`, which carries the same `code`/`missing`; a handler
// that catches it answers `missingConfig(err.missing, { message: err.message })`.
//
// Headers are `jsonResponse`'s: `content-type: application/json` and
// `cache-control: no-store` (a missing-config answer must never be cached).

import { jsonResponse } from './port-ctx.mjs';

export const CONFIGURATION_ERROR_CODE = 'configuration_error';

function normaliseMissing(missing) {
  const list = Array.isArray(missing) ? missing : [missing];
  const names = [];
  for (const item of list) {
    const name = typeof item === 'string' ? item.trim() : '';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The shared `"<NAME> not configured"` message naming every absent env var. */
export function configurationErrorMessage(missing) {
  const names = normaliseMissing(missing);
  return `${names.length ? names.join(', ') : 'Required configuration'} not configured`;
}

/**
 * Error subclass for throw sites (guards that cannot return a Response). It
 * carries the same taxonomy fields as `missingConfig` so a handler catch can
 * map it without parsing the message:
 *
 *   try { cfg = readConfig(env); } catch (err) {
 *     if (err instanceof ConfigurationError) {
 *       return missingConfig(err.missing, { message: err.message });
 *     }
 *     throw err;
 *   }
 */
export class ConfigurationError extends Error {
  constructor(missing, { message } = {}) {
    const names = normaliseMissing(missing);
    super(message || configurationErrorMessage(names));
    this.name = 'ConfigurationError';
    this.code = CONFIGURATION_ERROR_CODE;
    this.missing = names;
  }
}

/**
 * Answer 500 with the shared missing-configuration taxonomy:
 * `{ error, code: 'configuration_error', missing: [...] }`, plus any
 * non-taxonomy `extra` fields for envelopes that already carry them.
 */
export function missingConfig(missing, { message, extra } = {}) {
  const names = normaliseMissing(missing);
  const payload = {
    ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}),
    error: message || configurationErrorMessage(names),
    code: CONFIGURATION_ERROR_CODE,
    missing: names,
  };
  return jsonResponse(500, payload);
}
