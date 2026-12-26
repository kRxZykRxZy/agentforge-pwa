import test from 'node:test';
import assert from 'node:assert/strict';

// Regression: Worker 1101 "Cannot perform I/O on behalf of a different
// Durable Object" — db.js captured the first DO instance's SqlStorage
// adapter at import time; after eviction a new instance must be used.
function fakeAdapter(name, calls) {
  return {
    open: true,
    onWrite() { calls.push(`${name}:write`); },
    pragma() { return []; },
    exec() { calls.push(`${name}:exec`); },
    prepare(query) {
      calls.push(`${name}:prepare`);
      return {
        get() { return undefined; },
        all() {
          // PRAGMA table_info: pretend migrations already applied.
          if (String(query).startsWith('PRAGMA')) {
            return ['daytona_sandbox_id', 'daytona_session_id', 'last_read_at',
              'last_read_message_id', 'last_read_seq', 'reasoning_level',
              'plan_mode', 'plan_text', 'plan_approved', 'todo_json']
              .map((column) => ({ name: column }));
          }
          return [];
        },
        run() { return { changes: 1, lastInsertRowid: 1 }; }
      };
    }
  };
}

test('db resolves current Durable Object adapter on every operation', async () => {
  const calls = [];
  globalThis.__AGENTFORGE_DB_ADAPTER__ = fakeAdapter('first', calls);
  const dbModule = await import('../server/db.js');
  assert.deepEqual(dbModule.getActivePersistentRuns(), []);
  assert.ok(calls.some((c) => c.startsWith('first:')));

  // Simulate DO eviction: new instance injects its own adapter while the
  // module (and its cached state) survives in the isolate.
  calls.length = 0;
  globalThis.__AGENTFORGE_DB_ADAPTER__ = fakeAdapter('second', calls);
  dbModule.ensureSchema();
  assert.deepEqual(dbModule.getActivePersistentRuns(), []);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.startsWith('second:')), calls.join(','));
  delete globalThis.__AGENTFORGE_DB_ADAPTER__;
});
