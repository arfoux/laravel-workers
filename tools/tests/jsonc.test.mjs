import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inspectD1Target,
  inspectOnlyD1,
  inspectWranglerAccount,
  inspectWranglerName,
  JsoncError,
  parseJsonc,
  setWranglerCrons,
  setWranglerName,
  updateWranglerD1Id,
} from '../jsonc.mjs';

function cronsIn(text) {
  const root = parseJsonc(text);
  const triggers = root.entries.find((entry) => entry.key === 'triggers');
  if (!triggers) return null;
  const crons = triggers.value.entries.find((entry) => entry.key === 'crons');
  if (!crons) return null;
  return crons.value.items.map((item) => item.value);
}

const DB_ID = '9e355138-3a4c-4f5d-9b6e-2a1f0c7d8e9a';
const OTHER_ID = '11111111-2222-3333-4444-555555555555';

test('JSONC accepts comments, trailing commas, BOM and nested values', () => {
  const text = '\ufeff{\n'
    + '  // a line comment\n'
    + '  "name": "my-app",\n'
    + '  "d1_databases": [\n'
    + '    { "binding": "DB", "database_name": "my-app-db", "database_id": "REPLACE_WITH_D1_ID" },\n'
    + '  ],\n'
    + '  /* block comment */\n'
    + '  "observability": { "enabled": true },\n'
    + '}\n';
  const root = parseJsonc(text);
  assert.equal(root.type, 'object');
  assert.equal(root.entries.find((e) => e.key === 'name').value.value, 'my-app');
  assert.equal(inspectWranglerName(text).status, 'ok');
  assert.equal(inspectD1Target(text, 'my-app-db').status, 'placeholder');
});

test('JSONC rejects malformed input with a useful line and column', () => {
  assert.throws(
    () => parseJsonc('{\n  "name": "x",\n  "d1_databases": [ }\n}'),
    (error) => error instanceof JsoncError
      && /line 3/.test(error.message)
      && /column/.test(error.message),
  );
  assert.throws(() => parseJsonc('{\n  /* unterminated\n'), /unterminated block comment/);
  assert.throws(() => parseJsonc('{ "name": "x" } trailing'), /trailing content/);
  assert.throws(() => parseJsonc('{ "name": "x",, }'), /expected/);
});

test('setWranglerName changes only the name value and keeps comments', () => {
  const text = '{\n  // keep me\n  "name": "old-app",\n  "d1_databases": [\n'
    + '    { "database_name": "old-app-db", "database_id": "REPLACE_WITH_D1_ID" },\n'
    + '  ],\n}\n';
  const result = setWranglerName(text, 'new-app');
  assert.equal(result.status, 'set');
  assert.match(result.text, /\/\/ keep me/);
  assert.match(result.text, /"name": "new-app"/);
  assert.match(result.text, /"database_name": "old-app-db"/);
  assert.equal(setWranglerName(result.text, 'new-app').status, 'already');
});

test('name inspection refuses duplicates and non-strings', () => {
  assert.equal(inspectWranglerName('{ "name": "a", "name": "b" }').status, 'duplicate');
  assert.equal(inspectWranglerName('{ "name": 7 }').status, 'invalid');
  assert.equal(inspectWranglerName('{ "main": "x" }').status, 'missing');
  assert.equal(inspectWranglerName('[]').status, 'not-object');
});

test('account_id inspection reads only the top-level field', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.equal(inspectWranglerAccount(`{\n  // account_id: "fake"\n  "account_id": "${id}",\n}`).id, id);
  assert.equal(inspectWranglerAccount('{ "name": "x" }').status, 'missing');
  assert.equal(inspectWranglerAccount('{ "account_id": "a", "account_id": "b" }').status, 'duplicate');
  assert.equal(inspectWranglerAccount('{ "account_id": 7 }').status, 'invalid');
  assert.equal(inspectWranglerAccount('[]').status, 'not-object');
  assert.equal(inspectWranglerAccount('{ "env": { "account_id": "nested" } }').status, 'missing');
});

test('D1 injection picks the entry by name in a multi-entry config', () => {
  const text = `{
  // first database must not move
  "d1_databases": [
    { "binding": "OLD", "database_name": "old-db", "database_id": "${OTHER_ID}" },
    { "binding": "DB", "database_name": "app-db", "database_id": "${OTHER_ID}" },
  ],
}`;
  const result = updateWranglerD1Id(text, 'app-db', DB_ID);
  assert.equal(result.status, 'updated');
  assert.equal(inspectD1Target(result.text, 'old-db').id, OTHER_ID);
  assert.equal(inspectD1Target(result.text, 'app-db').id, DB_ID);
  assert.match(result.text, /first database must not move/);
});

test('placeholder injection rewrites its database_name and id, not the first entry', () => {
  const text = `{
  "d1_databases": [
    { "binding": "OTHER", "database_name": "other-db", "database_id": "${OTHER_ID}" },
    { "binding": "DB", "database_name": "generated-db", "database_id": "REPLACE_WITH_D1_ID" },
  ],
}`;
  const result = updateWranglerD1Id(text, 'renamed-db', DB_ID);
  assert.equal(result.status, 'set');
  assert.equal(inspectD1Target(result.text, 'other-db').id, OTHER_ID);
  const renamed = inspectD1Target(result.text, 'renamed-db');
  assert.equal(renamed.status, 'ok');
  assert.equal(renamed.id, DB_ID);
  assert.doesNotMatch(result.text, /REPLACE_WITH_D1_ID/);
});

test('placeholder without a name, outside d1, or duplicated is refused', () => {
  const noName = '{ "d1_databases": [ { "binding": "DB", "database_id": "REPLACE_WITH_D1_ID" } ] }';
  assert.equal(inspectD1Target(noName, 'app-db').status, 'missing-name');
  assert.equal(updateWranglerD1Id(noName, 'app-db', DB_ID).status, 'missing-name');

  const outside = '{ "note": "REPLACE_WITH_D1_ID", "d1_databases": [ { "database_name": "app-db", "database_id": "x" } ] }';
  assert.equal(inspectD1Target(outside, 'app-db').status, 'placeholder-outside');

  const ambiguous = '{ "d1_databases": [ { "database_name": "a", "database_id": "REPLACE_WITH_D1_ID" }, { "database_name": "b", "database_id": "REPLACE_WITH_D1_ID" } ] }';
  assert.equal(inspectD1Target(ambiguous, 'a').status, 'ambiguous');
});

test('D1 target inspection distinguishes missing arrays, entries, and ids', () => {
  assert.equal(inspectD1Target('{ "name": "x" }', 'app-db').status, 'no-d1');
  assert.equal(inspectD1Target('{ "d1_databases": {} }', 'app-db').status, 'invalid-d1');
  assert.equal(inspectD1Target('{ "d1_databases": [] }', 'app-db').status, 'no-entry');
  assert.equal(
    inspectD1Target('{ "d1_databases": [ { "database_name": "app-db" } ] }', 'app-db').status,
    'missing-id',
  );
  assert.equal(
    inspectD1Target('{ "d1_databases": [ { "database_name": "app-db", "database_id": 7 } ] }', 'app-db').status,
    'missing-id',
  );
});

test('comments that look like fields do not become D1 entries', () => {
  const text = `{
  // "d1_databases": [ { "database_name": "fake", "database_id": "REPLACE_WITH_D1_ID" } ]
  "d1_databases": [
    { "database_name": "real-db", "database_id": "${DB_ID}" },
  ],
}`;
  assert.equal(inspectD1Target(text, 'real-db').status, 'ok');
  assert.equal(inspectD1Target(text, 'fake').status, 'no-entry');
});

// inspectD1Target matches on database_name, so a config whose name is not the one
// a caller guessed reads as no-entry even though it binds a real database.
test('inspectOnlyD1 reads the single entry whatever its database_name', () => {
  const text = `{
  "name": "my-app",
  "d1_databases": [
    { "binding": "DB", "database_name": "renamed-in-the-account", "database_id": "${OTHER_ID}" },
  ],
}`;
  assert.equal(inspectD1Target(text, 'my-app-db').status, 'no-entry');
  const info = inspectOnlyD1(text);
  assert.equal(info.status, 'ok');
  assert.equal(info.id, OTHER_ID);
  assert.equal(info.name, 'renamed-in-the-account');

  // a placeholder is still reported as one, so the create path keeps working
  const placeholder = `{
  "d1_databases": [
    { "binding": "DB", "database_name": "my-app-db", "database_id": "REPLACE_WITH_D1_ID" },
  ],
}`;
  assert.equal(inspectOnlyD1(placeholder).status, 'placeholder');
  // ambiguous shapes are refused rather than guessed
  assert.equal(inspectOnlyD1('{ "name": "x" }').status, 'no-d1');
  assert.equal(inspectOnlyD1(`{
  "d1_databases": [
    { "database_name": "a", "database_id": "${DB_ID}" },
    { "database_name": "b", "database_id": "${OTHER_ID}" },
  ],
}`).status, 'ambiguous');
});

test('updateWranglerD1Id leaves an id-equal entry alone, name mismatch included', () => {
  const text = `{
  "name": "my-app",
  "d1_databases": [
    { "binding": "DB", "database_name": "renamed-in-the-account", "database_id": "${OTHER_ID}" },
  ],
}`;
  const result = updateWranglerD1Id(text, 'my-app-db', OTHER_ID);
  assert.equal(result.status, 'already');
  assert.equal(result.changed, false);
  assert.equal(result.text, text);
});

/*
 * setWranglerCrons — deploy adds dist/cron.json triggers while keeping manual
 * triggers and JSONC comments. A stale wrangler.jsonc used to deploy a Worker
 * whose schedule triggers were never installed.
 */
test('setWranglerCrons adds generated triggers and keeps comments and formatting', () => {
  const text = `{
  // keep me
  "name": "my-app",
  "d1_databases": [
    { "binding": "DB", "database_name": "my-app-db", "database_id": "REPLACE_WITH_D1_ID" },
  ],
}
`;
  const result = setWranglerCrons(text, ['* * * * *', '30 0 * * *']);
  assert.equal(result.status, 'set');
  assert.equal(result.changed, true);
  assert.deepEqual(result.added, ['* * * * *', '30 0 * * *']);
  assert.match(result.text, /\/\/ keep me/);
  assert.match(result.text, /"name": "my-app"/);
  assert.deepEqual(cronsIn(result.text), ['* * * * *', '30 0 * * *']);

  const again = setWranglerCrons(result.text, ['* * * * *', '30 0 * * *']);
  assert.equal(again.status, 'already');
  assert.equal(again.changed, false);
  assert.equal(again.text, result.text);
});

test('setWranglerCrons preserves manual triggers and handles trailing commas', () => {
  const text = `{
  "name": "my-app",
  // manual drain trigger stays
  "triggers": { "crons": ["*/5 * * * *",] },
}
`;
  const result = setWranglerCrons(text, ['* * * * *', '*/5 * * * *']);
  assert.equal(result.status, 'set');
  assert.deepEqual(result.added, ['* * * * *']);
  assert.match(result.text, /manual drain trigger stays/);
  assert.deepEqual(cronsIn(result.text), ['*/5 * * * *', '* * * * *']);

  const subset = setWranglerCrons(result.text, ['* * * * *']);
  assert.equal(subset.status, 'already');
  assert.equal(subset.changed, false);
  assert.equal(subset.text, result.text);
});

test('setWranglerCrons adds crons inside an existing triggers block or an empty object', () => {
  const withTriggers = '{\n  "name": "my-app",\n  "triggers": { "routes": [] },\n}\n';
  const result = setWranglerCrons(withTriggers, ['*/5 * * * *']);
  assert.equal(result.status, 'set');
  assert.deepEqual(cronsIn(result.text), ['*/5 * * * *']);
  assert.match(result.text, /"routes": \[\]/);

  const empty = setWranglerCrons('{}', ['* * * * *']);
  assert.equal(empty.status, 'set');
  assert.deepEqual(cronsIn(empty.text), ['* * * * *']);
});

test('setWranglerCrons refuses malformed triggers and invalid expressions', () => {
  const cases = [
    ['[]', 'invalid-root'],
    ['{ "triggers": [] }', 'invalid-triggers'],
    ['{ "triggers": 7 }', 'invalid-triggers'],
    ['{ "triggers": {}, "triggers": {} }', 'invalid-triggers'],
    ['{ "triggers": { "crons": "*/5 * * * *" } }', 'invalid-crons'],
    ['{ "triggers": { "crons": ["ok", 7] } }', 'invalid-crons'],
    ['{ "triggers": { "crons": [""] } }', 'invalid-crons'],
    ['{ "triggers": { "crons": [] }, "triggers": { "crons": [] } }', 'invalid-triggers'],
  ];
  for (const [text, status] of cases) {
    const result = setWranglerCrons(text, ['* * * * *']);
    assert.equal(result.status, status, text);
    assert.equal(result.changed, false, text);
    assert.equal(result.text, text, text);
  }
  assert.equal(setWranglerCrons('{ "name": "x" }', ['']).status, 'invalid-crons');
  assert.equal(setWranglerCrons('{ "name": "x" }', [7]).status, 'invalid-crons');
  assert.throws(() => setWranglerCrons('{ "triggers": ', ['* * * * *']), JsoncError);
});
