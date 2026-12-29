// tools/snapshot-schedule.mjs — fail-closed readiness for Laravel schedules.
//
// The compiled Worker can TRIGGER a cron schedule and enqueue each due event's
// metadata onto `env.QUEUE`, but it cannot execute Laravel event callbacks,
// artisan commands, or enforce `withoutOverlapping`/`onOneServer` semantics.
// Under the project's fail-closed rule a non-empty schedule therefore BLOCKS by
// default. Only an explicit registry acknowledgement
// (`scheduleExternalConsumer`: true or a non-empty reason string) lets the
// build proceed, and even then it must DECLARE the external consumer and any
// missing Cloudflare Queue consumer so the verdict can never read RUNS ON THE
// EDGE. A producer binding alone is not a consumer.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonc } from './jsonc.mjs';
import { jsoncValue, stripTomlComments } from './wrangler-crons.mjs';

/** Extract Queue producer/consumer declarations from wrangler.jsonc/toml. */
export function readWranglerQueues(appRoot) {
  const out = { producers: [], consumers: [] };
  const jsonc = join(appRoot, 'wrangler.jsonc');
  if (existsSync(jsonc)) {
    try {
      const cfg = jsoncValue(parseJsonc(readFileSync(jsonc, 'utf8')));
      const q = cfg && cfg.queues;
      if (q && typeof q === 'object') {
        if (Array.isArray(q.producers)) {
          for (const p of q.producers) {
            if (p && typeof p === 'object') {
              out.producers.push({ binding: String(p.binding || ''), queue: String(p.queue || '') });
            }
          }
        }
        if (Array.isArray(q.consumers)) {
          for (const c of q.consumers) {
            if (c && typeof c === 'object') out.consumers.push({ queue: String(c.queue || '') });
          }
        }
      }
      return out;
    } catch {
      /* malformed jsonc: fall through to toml like hasBinding does */
    }
  }
  const toml = join(appRoot, 'wrangler.toml');
  if (existsSync(toml)) {
    try {
      const text = stripTomlComments(readFileSync(toml, 'utf8'));
      const blocks = (table) =>
        text.split(new RegExp('\\[\\[' + table.split('.').join('\\.') + '\\]\\]')).slice(1)
          .map((b) => b.split(/\n\s*\[/)[0]);
      for (const b of blocks('queues.producers')) {
        const binding = /binding\s*=\s*"([^"]+)"/.exec(b)?.[1] || '';
        const queue = /queue\s*=\s*"([^"]+)"/.exec(b)?.[1] || '';
        out.producers.push({ binding, queue });
      }
      for (const b of blocks('queues.consumers')) {
        const queue = /queue\s*=\s*"([^"]+)"/.exec(b)?.[1] || '';
        out.consumers.push({ queue });
      }
    } catch {
      /* unreadable config: treated as declaring nothing */
    }
  }
  return out;
}

/** Read the explicit external-consumer acknowledgement from registry.json. */
export function scheduleAcknowledgement(registry) {
  const raw = registry && (registry.scheduleExternalConsumer ?? registry.scheduleOptOut);
  if (raw === true) return { acknowledged: true, reason: 'registry scheduleExternalConsumer=true' };
  if (typeof raw === 'string' && raw.trim()) return { acknowledged: true, reason: raw.trim() };
  return { acknowledged: false, reason: null };
}

const eventLabel = (e) => {
  const name = e?.name || 'closure';
  const expr = e?.expression ? ` (${e.expression})` : '';
  const cmd = e?.command ? ` [artisan command: ${e.command}]` : '';
  return `${name}${expr}${cmd}`;
};

/**
 * Build the readiness findings for a non-empty app schedule.
 *
 * @param {{ events: object[], queues: {producers: {binding:string,queue:string}[], consumers: {queue:string}[]}, ack: {acknowledged:boolean, reason:string|null} }} opts
 */
export function schedulePolicyFindings({ events, queues, ack }) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  if (!list.length) return [];
  const findings = [];
  const names = list.map(eventLabel).join(', ');
  const commands = list.filter((e) => e.command).map((e) => e.command);
  const overlap = list.filter((e) => e.without_overlapping).map((e) => e.name);
  const producer = (queues?.producers || []).find((p) => p && p.binding === 'QUEUE') || null;
  const queueName = producer?.queue || '';
  const consumer = queueName && (queues?.consumers || []).some((c) => c && c.queue === queueName);
  const limits = [
    commands.length ? `scheduled artisan command(s) never execute (${commands.join(', ')})` : '',
    overlap.length ? `withoutOverlapping is not enforced (${overlap.join(', ')})` : '',
    'the Worker only triggers the cron and queues event metadata; it does not run Laravel event callbacks',
  ].filter(Boolean);

  if (!ack?.acknowledged) {
    findings.push({
      route: null,
      area: 'schedule',
      severity: 'block',
      cause:
        `the app declares ${list.length} scheduled event(s) (${names}) that the compiled Worker cannot execute: ` +
        limits.join('; ') +
        '. By default this build fails closed instead of shipping a schedule that looks active but never runs.',
      fix:
        'remove the app schedule if the cron trigger is only needed to drain lw_jobs, OR declare an external consumer explicitly in registry.json: ' +
        '{ "scheduleExternalConsumer": "<where the consumer runs>" }, bind a Cloudflare Queue producer ' +
        '({"queues":{"producers":[{"binding":"QUEUE","queue":"<name>"}]}}) and deploy a consumer for that queue — ' +
        'the Worker only triggers/queues, so the external consumer must execute the events.',
      paths: [
        { tier: 'free', what: 'remove scheduled events you do not need at the edge (cron triggers still drain lw_jobs), or run the schedule outside the Worker (an HTTP cron calling POST /__lw/cron with LW_CRON_SECRET)' },
        { tier: 'free', what: 'keep the schedule and add "scheduleExternalConsumer" to registry.json plus a QUEUE producer and a consumer that executes the queued events (Cloudflare Queues free tier is limited)' },
      ],
    });
    return findings;
  }

  if (!producer || !queueName) {
    findings.push({
      route: null,
      area: 'schedule',
      severity: 'block',
      cause:
        `the app declares ${list.length} scheduled event(s) (${names}) and registry.json acknowledges an external consumer, ` +
        'but wrangler config has no QUEUE producer binding — the Worker would write due events to the in-memory queue and drop them when the invocation ends',
      fix:
        'add {"queues":{"producers":[{"binding":"QUEUE","queue":"<name>"}]}} to wrangler.jsonc and deploy a consumer for that queue, or remove the app schedule',
      paths: [
        { tier: 'free', what: 'bind the QUEUE producer in wrangler.jsonc and ensure the external consumer consumes it, or remove the schedule' },
      ],
    });
    return findings;
  }

  findings.push({
    route: null,
    area: 'schedule',
    severity: 'declared',
    cause:
      `the app declares ${list.length} scheduled event(s) (${names}); registry.json acknowledges an external consumer (${ack.reason}) ` +
      `and the Worker queues due events to "${queueName}"` +
      (consumer
        ? ' (a matching queues.consumers entry is declared in wrangler config)'
        : ' but wrangler config declares NO queues.consumers entry for that queue (producer-only binding) — the external consumer is outside this config') +
      `. The compiled Worker itself does NOT execute these events: ${limits.join('; ')}.`,
    fix:
      'keep the external consumer deployed and consuming the queue before relying on the schedule; add the matching queues.consumers entry if it is declared in wrangler config, and remove "scheduleExternalConsumer" once the schedule no longer ships',
    paths: [
      { tier: 'free', what: 'deploy the external consumer and add "queues":{"consumers":[{"queue":"' + queueName + '"}]} (or the equivalent wrangler config) so the queue is visibly consumed' },
      { tier: 'free', what: 'or remove the app schedule and keep only a cron trigger for lw_jobs' },
    ],
  });
  return findings;
}

export default { readWranglerQueues, scheduleAcknowledgement, schedulePolicyFindings };
