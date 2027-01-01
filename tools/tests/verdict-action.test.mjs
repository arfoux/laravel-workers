// tools/tests/verdict-action.test.mjs — the verdict action publishes parsed
// facts only, reads only the conventional log name inside the workspace, keeps
// one sticky PR comment, writes the same body to the job summary, and always
// exits 0 (fork-safe, token-optional, API failures are warnings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const main = join(repoRoot, 'action', 'verdict', 'main.mjs');
const fetchMock = pathToFileURL(
  join(repoRoot, 'tools', 'tests', '_verdict-fetch-mock.mjs')
).href;

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

function workspaceWithLog(log) {
  const root = mkdtempSync(join(tmpdir(), 'lw-verdict-'));
  const ws = join(root, 'workspace');
  mkdirSync(ws, { recursive: true });
  if (log !== undefined) writeFileSync(join(ws, 'edge-build.log'), log);
  return { root, ws };
}

const SCRUBBED_ENV = [
  'INPUT_LOG',
  'INPUT_COMMENT',
  'GITHUB_WORKSPACE',
  'GITHUB_SHA',
  'GITHUB_REPOSITORY',
  'GITHUB_STEP_SUMMARY',
  'PR_NUMBER',
  'IS_FORK',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'VERDICT_MOCK_MODE',
  'VERDICT_MOCK_LOG',
];

function run(ws, {
  inputLog = '',
  inputComment = 'false',
  sha = '',
  repo = '',
  pr = '',
  token = '',
  githubToken = '',
  fork = '',
  summary,
  mockMode = 'create',
  mockLog,
} = {}) {
  const env = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  Object.assign(env, {
    GITHUB_WORKSPACE: ws,
    INPUT_LOG: inputLog,
    GITHUB_SHA: sha,
    GITHUB_REPOSITORY: repo,
    PR_NUMBER: pr,
    IS_FORK: fork,
    GH_TOKEN: token,
    GITHUB_TOKEN: githubToken,
    VERDICT_MOCK_MODE: mockMode,
  });
  if (inputComment !== null) env.INPUT_COMMENT = inputComment;
  if (summary !== undefined) env.GITHUB_STEP_SUMMARY = summary;
  if (mockLog !== undefined) env.VERDICT_MOCK_LOG = mockLog;
  return spawnSync(process.execPath, ['--import', fetchMock, main], {
    encoding: 'utf8',
    env,
  });
}

function readRequests(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function bodyOf(stdout) {
  const footer = '</sub>\n';
  const at = stdout.indexOf(footer);
  assert.notEqual(at, -1, `verdict footer missing from stdout:\n${stdout}`);
  return stdout.slice(0, at + footer.length);
}

const LOG = [
  'coverage: all 7 route(s) handled',
  'READINESS: RUNS WITH DECLARED GAPS',
  'schema: sqlite (12 table(s))',
  'declared gaps (2)',
  'SECRET-CANARY-DO-NOT-PUBLISH',
  'https://attacker.example/steal?x=[click here]',
].join('\n');

test('the comment carries parsed verdict fields, never raw log lines', () => {
  const { root, ws } = workspaceWithLog(LOG);
  try {
    const r = run(ws, { sha: '0123456789abcdef', repo: 'acme/app' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: RUNS WITH DECLARED GAPS/);
    assert.match(r.stdout, /\*\*7\/7 routes\*\* handled/);
    assert.match(r.stdout, /\*\*12 tables\*\*/);
    assert.match(r.stdout, /commit `0123456`/);
    assert.match(r.stdout, /acme\/app/);
    assert.doesNotMatch(r.stdout, /SECRET-CANARY-DO-NOT-PUBLISH/);
    assert.doesNotMatch(r.stdout, /attacker\.example/);
    assert.doesNotMatch(r.stdout, /declared gaps \(2\)/);
  } finally {
    cleanup(root);
  }
});

test('INPUT_LOG cannot point outside the workspace', () => {
  const { root, ws } = workspaceWithLog('READINESS: RUNS ON THE EDGE\n');
  try {
    writeFileSync(join(root, 'secret.txt'), 'OUTSIDE-CANARY');
    const r = run(ws, { inputLog: join(root, 'secret.txt') });
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /OUTSIDE-CANARY/);
    // The ignored path falls back to the workspace log, not to the secret.
    assert.match(r.stdout, /### Verdict: RUNS ON THE EDGE/);
  } finally {
    cleanup(root);
  }
});

test('an attacker-chosen verdict string is replaced, not republished', () => {
  const { root, ws } = workspaceWithLog('READINESS: [click](https://attacker.example)\n');
  try {
    const r = run(ws);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: UNKNOWN/);
    assert.doesNotMatch(r.stdout, /attacker\.example/);
  } finally {
    cleanup(root);
  }
});

test('no READINESS block reports BUILD FAILED without publishing raw log text', () => {
  const log = [
    'coverage: all 3 route(s) handled',
    'BUILD FAILED: manifest missing',
    'NO-VERDICT-CANARY https://attacker.example/[click]',
  ].join('\n');
  const { root, ws } = workspaceWithLog(log);
  const summary = join(root, 'summary.md');
  try {
    const r = run(ws, { summary, repo: 'acme/app' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: BUILD FAILED/);
    assert.match(r.stdout, /produced no READINESS block, so nothing was verified\./);
    assert.doesNotMatch(r.stdout, /NO-VERDICT-CANARY/);
    assert.doesNotMatch(r.stdout, /attacker\.example/);
    const body = bodyOf(r.stdout);
    assert.equal(readFileSync(summary, 'utf8'), body);
    assert.match(body, /^<!-- verdict -->\n/);
  } finally {
    cleanup(root);
  }
});

test('DOES NOT RUN never claims the app ships, with or without declared gaps', () => {
  const cases = [
    {
      log: [
        'READINESS: DOES NOT RUN',
        '  the edge cannot serve this (1):',
        '    POST /edge/upload  BLOCK-CANARY https://attacker.example',
        '  declared gaps — your decision, and they ship (2):',
        '    GET /ignored  ignored by the app',
        '  schema: dist/schema.sql (2 table(s))',
      ].join('\n'),
      expectation: /The build found blocking findings and 2 declared gaps; nothing ships until the blocking findings are resolved\./,
      fact: /\*\*2 tables\*\* in `dist\/schema\.sql`/,
    },
    {
      log: 'coverage: all 3 route(s) handled\nREADINESS: DOES NOT RUN\n',
      expectation: /The build found blocking findings; nothing ships until they are resolved\./,
      fact: /\*\*3\/3 routes\*\* handled/,
    },
  ];
  for (const scenario of cases) {
    const { root, ws } = workspaceWithLog(scenario.log);
    try {
      const r = run(ws);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /### Verdict: DOES NOT RUN/);
      assert.match(r.stdout, scenario.expectation);
      assert.match(r.stdout, scenario.fact);
      assert.doesNotMatch(r.stdout, /ships as-is/);
      assert.doesNotMatch(r.stdout, /No declared gaps/);
      assert.doesNotMatch(r.stdout, /BLOCK-CANARY|attacker\.example/);
    } finally {
      cleanup(root);
    }
  }
});

test('a missing log file still reports BUILD FAILED and exits 0', () => {
  const { root, ws } = workspaceWithLog();
  try {
    const r = run(ws);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /cannot read edge-build\.log/);
    assert.match(r.stdout, /### Verdict: BUILD FAILED/);
    assert.match(r.stdout, /produced no READINESS block/);
  } finally {
    cleanup(root);
  }
});

test('RUNS and a single declared gap render their own wording', () => {
  const clean = workspaceWithLog(
    'coverage: all 2 route(s) handled\nREADINESS: RUNS ON THE EDGE\n'
  );
  try {
    const r = run(clean.ws);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: RUNS ON THE EDGE/);
    assert.match(
      r.stdout,
      /No declared gaps: every route is compiled, snapshotted or ported\./
    );
    assert.doesNotMatch(r.stdout, /\*\*\d+ declared gap/);
  } finally {
    cleanup(clean.root);
  }

  const gapped = workspaceWithLog([
    'READINESS: RUNS WITH DECLARED GAPS',
    '  declared gaps — your decision, and they ship (1):',
  ].join('\n'));
  try {
    const r = run(gapped.ws);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: RUNS WITH DECLARED GAPS/);
    assert.match(
      r.stdout,
      /\*\*1 declared gap\*\* — the app answers it; it ships as-is\./
    );
    assert.doesNotMatch(r.stdout, /\*\*1 declared gaps\*\*/);
  } finally {
    cleanup(gapped.root);
  }
});

test('CRLF build logs parse the same as LF logs', () => {
  const log =
    [
      'coverage: all 4 route(s) handled',
      'READINESS: RUNS ON THE EDGE',
      '  schema: dist/schema.sql (3 table(s))',
      'after-block note',
    ].join('\r\n') + '\r\n';
  const { root, ws } = workspaceWithLog(log);
  try {
    const r = run(ws);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /### Verdict: RUNS ON THE EDGE/);
    assert.match(r.stdout, /\*\*4\/4 routes\*\* handled/);
    assert.match(r.stdout, /\*\*3 tables\*\* in `dist\/schema\.sql`/);
  } finally {
    cleanup(root);
  }
});

test('job summary gets the same body and comment:false makes no API request', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const summary = join(root, 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'false',
      summary,
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: 'ghs_secret',
      sha: '0123456789abcdef',
    });
    assert.equal(r.status, 0, r.stderr);
    const body = bodyOf(r.stdout);
    assert.equal(readFileSync(summary, 'utf8'), body);
    assert.equal(r.stdout.slice(body.length), 'verdict: comment disabled\n');
    assert.match(
      body,
      /^<!-- verdict -->\n<img src="https:\/\/github\.com\/arfoux\/laravel-workers\/raw\/main\/docs\/logo\.png\?raw=1" width="20" height="20" alt="laravel-workers" align="top"> \*\*laravel-workers\*\* · edge gate\n/
    );
    assert.match(body, /### Verdict: RUNS WITH DECLARED GAPS/);
    assert.match(body, /<sub>Verdict · edge gate for `acme\/app`<\/sub>\n$/);
    assert.deepEqual(readRequests(mockLog), []);
  } finally {
    cleanup(root);
  }
});

test('creates one sticky comment when none exists, with the same body and the preferred token', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const summary = join(root, 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: null, // INPUT_COMMENT unset: default is on
      summary,
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: 'app-token',
      githubToken: 'default-token',
      sha: '0123456789abcdef',
    });
    assert.equal(r.status, 0, r.stderr);
    const body = bodyOf(r.stdout);
    assert.equal(readFileSync(summary, 'utf8'), body);
    assert.match(r.stdout, /verdict: comment created\n$/);

    const reqs = readRequests(mockLog);
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].method, 'GET');
    assert.equal(
      reqs[0].url,
      'https://api.github.com/repos/acme/app/issues/42/comments?per_page=100&page=1'
    );
    assert.equal(reqs[1].method, 'POST');
    assert.equal(
      reqs[1].url,
      'https://api.github.com/repos/acme/app/issues/42/comments'
    );
    assert.equal(reqs[1].headers.authorization, 'Bearer app-token');
    assert.equal(reqs[1].headers.accept, 'application/vnd.github+json');
    assert.equal(reqs[1].headers['x-github-api-version'], '2022-11-28');
    assert.equal(reqs[1].headers['user-agent'], 'laravel-workers-verdict');
    assert.deepEqual(JSON.parse(reqs[1].body), { body });
    assert.match(body, /^<!-- verdict -->/);
  } finally {
    cleanup(root);
  }
});

test('updates the existing sticky comment instead of creating a duplicate', () => {
  const { root, ws } = workspaceWithLog('READINESS: RUNS ON THE EDGE\n');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      mockLog,
      mockMode: 'update',
      repo: 'acme/app',
      pr: '42',
      token: 'tok',
    });
    assert.equal(r.status, 0, r.stderr);
    const body = bodyOf(r.stdout);
    assert.match(r.stdout, /verdict: comment updated\n$/);
    const reqs = readRequests(mockLog);
    assert.deepEqual(
      reqs.map((q) => `${q.method} ${q.url}`),
      [
        'GET https://api.github.com/repos/acme/app/issues/42/comments?per_page=100&page=1',
        'PATCH https://api.github.com/repos/acme/app/issues/comments/3',
      ]
    );
    assert.deepEqual(JSON.parse(reqs[1].body), { body });
    assert.equal(reqs.filter((q) => q.method === 'POST').length, 0);
  } finally {
    cleanup(root);
  }
});

test('finds the sticky comment across comment pages', () => {
  const { root, ws } = workspaceWithLog('READINESS: RUNS ON THE EDGE\n');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      mockLog,
      mockMode: 'paginate',
      repo: 'acme/app',
      pr: '7',
      token: 'tok',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: comment updated\n$/);
    const reqs = readRequests(mockLog);
    assert.deepEqual(
      reqs.map((q) => `${q.method} ${q.url}`),
      [
        'GET https://api.github.com/repos/acme/app/issues/7/comments?per_page=100&page=1',
        'GET https://api.github.com/repos/acme/app/issues/7/comments?per_page=100&page=2',
        'PATCH https://api.github.com/repos/acme/app/issues/comments/889',
      ]
    );
    assert.deepEqual(JSON.parse(reqs[2].body), { body: bodyOf(r.stdout) });
  } finally {
    cleanup(root);
  }
});

test('fork pull requests skip the comment even with a token and exit 0', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const summary = join(root, 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      summary,
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: 'app-token',
      fork: 'true',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: fork: read-only token, comment skipped\n$/);
    assert.equal(readFileSync(summary, 'utf8'), bodyOf(r.stdout));
    assert.deepEqual(readRequests(mockLog), []);
  } finally {
    cleanup(root);
  }
});

test('an empty GH_TOKEN falls back to GITHUB_TOKEN for the comment', () => {
  const { root, ws } = workspaceWithLog('READINESS: RUNS ON THE EDGE\n');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: '',
      githubToken: 'default-token',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: comment created\n$/);
    const reqs = readRequests(mockLog);
    assert.deepEqual(reqs.map((q) => q.method), ['GET', 'POST']);
    assert.equal(reqs[1].headers.authorization, 'Bearer default-token');
  } finally {
    cleanup(root);
  }
});

test('a run without a token skips the comment and exits 0', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const summary = join(root, 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      summary,
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: '',
      githubToken: '',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: no repo\/token, comment skipped\n$/);
    assert.equal(readFileSync(summary, 'utf8'), bodyOf(r.stdout));
    assert.deepEqual(readRequests(mockLog), []);
  } finally {
    cleanup(root);
  }
});

test('a push run without a PR number skips the comment and keeps the summary', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const summary = join(root, 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      summary,
      mockLog,
      repo: 'acme/app',
      pr: '',
      token: 'ghs_token',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: not a pull request\n$/);
    assert.equal(readFileSync(summary, 'utf8'), bodyOf(r.stdout));
    assert.deepEqual(readRequests(mockLog), []);
  } finally {
    cleanup(root);
  }
});

test('API failures warn, exit 0, and keep the job summary', async (t) => {
  const cases = [
    {
      mode: 'list-fail',
      warning: /list comments: 403 Resource not accessible by integration/,
      methods: ['GET'],
    },
    {
      mode: 'create-fail',
      warning: /write comment: 500 server error/,
      methods: ['GET', 'POST'],
    },
    {
      mode: 'patch-fail',
      warning: /write comment: 403 forbidden/,
      methods: ['GET', 'PATCH'],
    },
    {
      mode: 'reject-get',
      warning: /comment failed \(build result unchanged\): socket hang up/,
      methods: ['GET'],
    },
    {
      mode: 'reject-write',
      warning: /comment failed \(build result unchanged\): socket hang up/,
      methods: ['GET', 'POST'],
    },
    {
      mode: 'bad-json',
      warning: /comment failed \(build result unchanged\):/,
      methods: ['GET'],
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.mode, () => {
      const { root, ws } = workspaceWithLog('READINESS: RUNS ON THE EDGE\n');
      const summary = join(root, 'summary.md');
      const mockLog = join(root, 'requests.ndjson');
      try {
        const r = run(ws, {
          inputComment: 'true',
          summary,
          mockLog,
          mockMode: scenario.mode,
          repo: 'acme/app',
          pr: '42',
          token: 'tok',
        });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stderr, /verdict: comment failed \(build result unchanged\):/);
        assert.match(r.stderr, scenario.warning);
        assert.doesNotMatch(r.stderr, /UnhandledPromiseRejection/);
        const body = bodyOf(r.stdout);
        assert.match(body, /### Verdict: RUNS ON THE EDGE/);
        assert.doesNotMatch(r.stdout, /verdict: comment (created|updated)/);
        assert.equal(readFileSync(summary, 'utf8'), body);
        assert.deepEqual(
          readRequests(mockLog).map((q) => q.method),
          scenario.methods
        );
      } finally {
        cleanup(root);
      }
    });
  }
});

test('a job-summary write failure warns, keeps exit 0 and still posts the comment', () => {
  const { root, ws } = workspaceWithLog(LOG);
  const missingSummary = join(root, 'missing-dir', 'summary.md');
  const mockLog = join(root, 'requests.ndjson');
  try {
    const r = run(ws, {
      inputComment: 'true',
      summary: missingSummary,
      mockLog,
      repo: 'acme/app',
      pr: '42',
      token: 'tok',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /verdict: cannot write job summary/);
    const body = bodyOf(r.stdout);
    assert.match(r.stdout, /verdict: comment created\n$/);
    const reqs = readRequests(mockLog);
    assert.deepEqual(reqs.map((q) => q.method), ['GET', 'POST']);
    assert.deepEqual(JSON.parse(reqs[1].body), { body });
    assert.equal(existsSync(missingSummary), false);
  } finally {
    cleanup(root);
  }
});
