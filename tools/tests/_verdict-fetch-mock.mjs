// tools/tests/_verdict-fetch-mock.mjs — deterministic `fetch` for the verdict
// action tests, preloaded with `node --import`. Records every request as one
// JSON line and never touches the network.
import { appendFileSync } from 'node:fs';

const MARKER = '<!-- verdict -->';
const mode = process.env.VERDICT_MOCK_MODE || 'create';
const logPath = process.env.VERDICT_MOCK_LOG || '';

function record(entry) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function text(status, body) {
  return new Response(body, { status });
}

function pageOf(url) {
  const m = /[?&]page=(\d+)/.exec(url);
  return m ? Number(m[1]) : 1;
}

function listComments(url) {
  const page = pageOf(url);
  if (mode === 'paginate') {
    if (page === 1) {
      return Array.from({ length: 100 }, (_, i) => ({
        id: 1000 + i,
        body: `ordinary comment ${i}`,
      }));
    }
    if (page === 2) {
      return [
        { id: 888, body: 'ordinary comment' },
        { id: 889, body: `${MARKER}\nold sticky body` },
      ];
    }
    return [];
  }
  if (mode === 'update' || mode === 'patch-fail') {
    return [
      { id: 1, body: 'human comment' },
      { id: 2, body: `quotes ${MARKER} but does not start with it` },
      { id: 3, body: `${MARKER}\nold sticky body` },
    ];
  }
  return [];
}

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  const method = String(init.method || 'GET').toUpperCase();
  record({ url: target, method, headers: init.headers || {}, body: init.body ?? null });

  if (mode === 'reject-get' && method === 'GET') throw new Error('socket hang up');
  if (mode === 'reject-write' && method !== 'GET') throw new Error('socket hang up');
  if (mode === 'list-fail' && method === 'GET') {
    return text(403, 'Resource not accessible by integration');
  }
  if (mode === 'bad-json' && method === 'GET') return text(200, 'not json');
  if (mode === 'create-fail' && method === 'POST') return text(500, 'server error');
  if (mode === 'patch-fail' && method === 'PATCH') return text(403, 'forbidden');

  if (method === 'GET') return json(200, listComments(target));
  if (method === 'PATCH') return json(200, { id: 3, body: 'updated' });
  if (method === 'POST') return json(201, { id: 99, body: 'created' });
  return text(405, 'method not allowed');
};
