import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Regression: "Live connection interrupted. Reconnecting…" stuck forever.
// Hibernated DO sockets survived eviction but their in-memory listeners
// did not, the client never resent subscribe, and the error banner was
// never cleared on reconnect.
const eventRows = [
  { id: 5, run_id: 'run1', type: 'token', data_json: JSON.stringify({ token: 'hi' }), created_at: 't' }
];
globalThis.__AGENTFORGE_DB_ADAPTER__ = {
  open: true,
  onWrite() {},
  pragma() { return []; },
  exec() {},
  prepare(query) {
    return {
      get(id) {
        if (String(query).includes('FROM runs')) return { id, status: 'running' };
        return undefined;
      },
      all(runId, after = 0) {
        if (String(query).includes('FROM events')) return eventRows.filter((r) => r.id > after);
        if (String(query).startsWith('PRAGMA')) return [];
        return [];
      },
      run() { return { changes: 1, lastInsertRowid: 6 }; }
    };
  }
};

function fakeSocket(attachment = null) {
  return {
    sent: [],
    attachment,
    send(data) { this.sent.push(JSON.parse(data)); },
    serializeAttachment(value) { this.attachment = value; },
    deserializeAttachment() { return this.attachment; },
    addEventListener() {},
    close() { this.closed = true; }
  };
}

test('hibernated socket restores subscription, replays missed, pings pong', async () => {
  const app = await import('../worker/app.js');
  const socket = fakeSocket({ runId: 'run1', after: 0 });
  assert.equal(app.restoreLiveSockets([socket]), 1);
  assert.ok(socket.sent.some((p) => p.type === 'event' && p.event.event_id === 5));
  assert.ok(socket.sent.some((p) => p.type === 'subscribed' && p.lastEventId === 5));
  assert.deepEqual(socket.attachment, { runId: 'run1', after: 5 });

  // Heartbeat after eviction: detach (listeners lost), ping re-attaches.
  app.detachLiveSocket(socket);
  socket.sent = [];
  app.handleLiveSocketMessage(socket, JSON.stringify({ type: 'ping', runId: 'run1', after: 5 }));
  assert.ok(socket.sent.some((p) => p.type === 'subscribed'));
  assert.ok(socket.sent.some((p) => p.type === 'pong'));
  assert.equal(socket.closed, undefined);
});

test('client heartbeat, watchdog, polling fallback and banner clear', () => {
  const ui = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(ui, /type: 'ping', runId: currentRun\.id, after/);
  assert.match(ui, /70000/);
  assert.match(ui, /events\/history\?after=/);
  assert.match(ui, /packet\.type === 'subscribed' \|\| packet\.type === 'pong'/);
  assert.match(ui, /clearLiveError/);
  assert.match(ui, /visibilitychange/);
  const worker = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  assert.match(worker, /restoreLiveSockets\(this\.ctx\.getWebSockets\(\)\)/);
  assert.doesNotMatch(worker, /Reconnect to resume live events/);
});
