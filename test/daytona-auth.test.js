import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDaytonaApiKey, isDaytonaAccessError } from '../server/daytona-auth.js';

test('normalizes common Render secret paste formats', () => {
  assert.equal(normalizeDaytonaApiKey('  dtn_example  '), 'dtn_example');
  assert.equal(normalizeDaytonaApiKey('"dtn_example"'), 'dtn_example');
  assert.equal(normalizeDaytonaApiKey("'dtn_example'"), 'dtn_example');
  assert.equal(normalizeDaytonaApiKey('DAYTONA_API_KEY=dtn_example'), 'dtn_example');
  assert.equal(normalizeDaytonaApiKey('Bearer dtn_example'), 'dtn_example');
  assert.equal(normalizeDaytonaApiKey('\uFEFFdtn_example'), 'dtn_example');
});

test('classifies stale sandbox access errors', () => {
  assert.equal(isDaytonaAccessError({ statusCode: 401 }), true);
  assert.equal(isDaytonaAccessError({ statusCode: 403 }), true);
  assert.equal(isDaytonaAccessError({ statusCode: 404 }), true);
  assert.equal(isDaytonaAccessError({ statusCode: 500 }), false);
});
