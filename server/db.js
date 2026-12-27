import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { restoreDatabaseSnapshot, startDatabasePersistence, scheduleDatabaseSnapshot } from './persistence.js';

const runEventEmitter = new EventEmitter();
runEventEmitter.setMaxListeners(0);
export const onRunEvent = (listener) => { runEventEmitter.on('event', listener); return () => runEventEmitter.off('event', listener); };
export const onRunMessage = (listener) => { runEventEmitter.on('message', listener); return () => runEventEmitter.off('message', listener); };

// Hosts:
// - Node (Render/local): better-sqlite3 file, snapshotted to Supabase.
// - Cloudflare Workers: each Durable Object instance injects a synchronous
//   SQLite adapter (ctx.storage.sql) as globalThis.__AGENTFORGE_DB_ADAPTER__.
//   It must be resolved on every operation, never captured at import time:
//   module state can outlive a DO instance in an isolate, and using the old
//   instance's SqlStorage throws "Cannot perform I/O on behalf of a
//   different Durable Object" (Worker error 1101). Writes schedule a
//   Supabase JSON snapshot via adapter.onWrite. Same schema/SQL either way.
const currentAdapter = () => globalThis.__AGENTFORGE_DB_ADAPTER__ || null;
let rawDb = null;
if (!currentAdapter()) {
  const [{ default: Database }, fs, path] = await Promise.all([
    import('better-sqlite3'), import('node:fs'), import('node:path')
  ]);
  const dbPath = path.default.resolve(process.env.DATABASE_PATH || './data/agentforge.sqlite');
  fs.default.mkdirSync(path.default.dirname(dbPath), { recursive: true });
  await restoreDatabaseSnapshot(dbPath);
  rawDb = new Database(dbPath);
  rawDb.pragma('journal_mode = WAL');
  rawDb.pragma('foreign_keys = ON');
  rawDb.pragma('busy_timeout = 5000');
}
export const isDurableObjectDb = Boolean(currentAdapter());

const activeDb = () => {
  const adapter = currentAdapter();
  if (adapter) return adapter;
  if (!rawDb) throw new Error('Database adapter is not configured for this Durable Object instance.');
  return rawDb;
};

// Keep SQLite as the fast single-instance working cache; snapshots are durably stored in private Supabase Storage.
export const db = new Proxy({}, {
  get(_target, property) {
    if (property === 'prepare') return (...args) => {
      const adapter = currentAdapter();
      const statement = activeDb().prepare(...args);
      return new Proxy(statement, {
        get(inner, key) {
          if (key === 'run') return (...params) => {
            const result = inner.run(...params);
            if (adapter) adapter.onWrite?.();
            else scheduleDatabaseSnapshot();
            return result;
          };
          const value = Reflect.get(inner, key, inner);
          return typeof value === 'function' ? value.bind(inner) : value;
        }
      });
    };
    if (property === 'exec') return (...args) => {
      const adapter = currentAdapter();
      const result = activeDb().exec(...args);
      if (adapter) adapter.onWrite?.();
      return result;
    };
    const target = activeDb();
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }
});

// Idempotent; called at import and again on every DO boot, because a
// cached module must not assume a previous instance created the schema.
export function ensureSchema() {
db.exec(`
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  daytona_sandbox_id TEXT,
  daytona_session_id TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  run_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT NOT NULL,
  executor_model TEXT NOT NULL,
  reviewer_model TEXT,
  duration_hours REAL,
  iteration INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  expires_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_conversation ON runs(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
CREATE TABLE IF NOT EXISTS context_compactions (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS encrypted_secrets (name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, headers_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT, last_tools_json TEXT, last_tested_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'memory', title TEXT NOT NULL, body TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]', source TEXT, conversation_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_items_kind_updated ON memory_items(kind, updated_at DESC);
`);

const runColumns = new Set(db.prepare('PRAGMA table_info(runs)').all().map((column) => column.name));
for (const [name, type] of [['reasoning_level', 'TEXT'], ['plan_mode', 'INTEGER DEFAULT 0'],
  ['plan_text', 'TEXT'], ['plan_approved', 'INTEGER DEFAULT 0'], ['todo_json', 'TEXT']]) {
  if (!runColumns.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
}
const conversationColumns = new Set(db.prepare('PRAGMA table_info(conversations)').all().map((column) => column.name));
if (!conversationColumns.has('daytona_sandbox_id')) db.exec('ALTER TABLE conversations ADD COLUMN daytona_sandbox_id TEXT');
if (!conversationColumns.has('daytona_session_id')) db.exec('ALTER TABLE conversations ADD COLUMN daytona_session_id TEXT');
if (!conversationColumns.has('last_read_at')) db.exec('ALTER TABLE conversations ADD COLUMN last_read_at TEXT');
if (!conversationColumns.has('last_read_message_id')) db.exec('ALTER TABLE conversations ADD COLUMN last_read_message_id TEXT');
if (!conversationColumns.has('last_read_seq')) db.exec('ALTER TABLE conversations ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0');
}
ensureSchema();

const now = () => new Date().toISOString();
export const createId = () => crypto.randomUUID();

export function createConversation(mode, title = 'New workspace conversation') {
  const id = createId();
  const timestamp = now();
  db.prepare('INSERT INTO conversations (id, mode, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, mode, title.slice(0, 120), timestamp, timestamp);
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

export function appendMessage({ conversationId, runId = null, role, content = '', metadata = null }) {
  const id = createId();
  const timestamp = now();
  db.prepare(`INSERT INTO messages (id, conversation_id, run_id, role, content, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, conversationId, runId, role, String(content ?? ''), metadata ? JSON.stringify(metadata) : null, timestamp);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(timestamp, conversationId);
  const saved = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (runId) runEventEmitter.emit('message', {
    id, run_id: runId, conversation_id: conversationId, role, content: String(content ?? ''),
    metadata: metadata || null, created_at: timestamp
  });
  return saved;
}

const decodeRow = (row) => ({ ...row, metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null });

export function getMessages(conversationId, limit = 80) {
  // Order by rowid (insertion order), never created_at/id: same-millisecond
  // timestamps with UUID tie-breaks re-ordered history between steps and
  // destroyed the provider prompt-cache prefix.
  return db.prepare(`SELECT * FROM (
    SELECT rowid AS seq, * FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?
  ) ORDER BY seq ASC`).all(conversationId, limit).map(decodeRow);
}

// Full append-only history for model context (no sliding window: dropping
// old messages shifts the prompt prefix and kills cached input).
export function getAllMessages(conversationId) {
  return db.prepare('SELECT rowid AS seq, * FROM messages WHERE conversation_id = ? ORDER BY rowid ASC')
    .all(conversationId).map(decodeRow);
}

export function getMessagesAfter(conversationId, afterSeq = 0) {
  return db.prepare('SELECT rowid AS seq, * FROM messages WHERE conversation_id = ? AND rowid > ? ORDER BY rowid ASC')
    .all(conversationId, afterSeq).map(decodeRow);
}

export function getContextCompaction(conversationId) {
  return db.prepare('SELECT * FROM context_compactions WHERE conversation_id = ?').get(conversationId) || null;
}

export function setContextCompaction(conversationId, summary, throughSeq) {
  db.prepare(`INSERT INTO context_compactions (conversation_id, summary, through_seq, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET summary = excluded.summary,
      through_seq = excluded.through_seq, created_at = excluded.created_at`)
    .run(conversationId, summary, throughSeq, now());
}

export function createRun({ conversationId, mode, prompt, executorModel, reviewerModel = null, durationHours = null, reasoningLevel = null, planMode = false }) {
  const id = createId();
  const timestamp = now();
  const expiresAt = durationHours ? new Date(Date.now() + durationHours * 60 * 60 * 1000).toISOString() : null;
  db.prepare(`INSERT INTO runs (id, conversation_id, mode, status, prompt, executor_model, reviewer_model,
    duration_hours, created_at, updated_at, expires_at, reasoning_level, plan_mode) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, conversationId, mode, prompt, executorModel, reviewerModel, durationHours, timestamp, timestamp, expiresAt, reasoningLevel, planMode ? 1 : 0);
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
}

export function setConversationSandbox(conversationId, sandboxId, sessionId = null) {
  db.prepare('UPDATE conversations SET daytona_sandbox_id = ?, daytona_session_id = ?, updated_at = ? WHERE id = ?')
    .run(sandboxId, sessionId, now(), conversationId);
}

export function getRun(id) {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
}

export function updateRun(id, fields) {
  const allowed = ['status', 'started_at', 'updated_at', 'ended_at', 'iteration', 'error', 'plan_text', 'plan_approved', 'todo_json', 'reasoning_level'];
  const entries = Object.entries(fields).filter(([key]) => allowed.includes(key));
  if (!entries.length) return getRun(id);
  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  db.prepare(`UPDATE runs SET ${assignments} WHERE id = ?`).run(...entries.map(([, value]) => value), id);
  return getRun(id);
}

export function emitEvent(runId, type, data = {}) {
  const createdAt = now();
  const result = db.prepare('INSERT INTO events (run_id, type, data_json, created_at) VALUES (?, ?, ?, ?)')
    .run(runId, type, JSON.stringify(data), createdAt);
  const event = { event_id: Number(result.lastInsertRowid), run_id: runId, type, ...data, created_at: createdAt };
  runEventEmitter.emit('event', event);
  return event.event_id;
}

export function listEvents(runId, after = 0, limit = 500) {
  return db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
    .all(runId, after, limit).map((row) => ({ ...row, data: JSON.parse(row.data_json) }));
}

export function markConversationRead(conversationId) {
  const latest = db.prepare(`SELECT rowid AS seq, id, created_at FROM messages
    WHERE conversation_id = ? AND role IN ('user','assistant') AND TRIM(content) <> ''
    ORDER BY rowid DESC LIMIT 1`).get(conversationId);
  const readAt = latest?.created_at || now();
  const result = db.prepare(`UPDATE conversations
    SET last_read_at = ?, last_read_message_id = ?, last_read_seq = MAX(COALESCE(last_read_seq, 0), ?)
    WHERE id = ?`).run(readAt, latest?.id || null, latest?.seq || 0, conversationId);
  if (!result.changes) return null;
  return db.prepare(`SELECT id, last_read_at, last_read_message_id, last_read_seq,
    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id
      AND m.role = 'assistant' AND TRIM(m.content) <> '' AND m.rowid > COALESCE(conversations.last_read_seq, 0)) AS unread_count
    FROM conversations WHERE id = ?`).get(conversationId);
}

export function listConversations(limit = 30) {
  return db.prepare(`SELECT c.*,
    (SELECT content FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')
      ORDER BY m.rowid DESC LIMIT 1) AS last_message,
    (SELECT id FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')
      ORDER BY m.rowid DESC LIMIT 1) AS last_message_id,
    (SELECT rowid FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user','assistant')
      ORDER BY m.rowid DESC LIMIT 1) AS last_message_seq,
    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id
      AND m.role = 'assistant' AND TRIM(m.content) <> '' AND m.rowid > COALESCE(c.last_read_seq, 0)) AS unread_count
    FROM conversations c ORDER BY c.updated_at DESC LIMIT ?`).all(limit);
}

export function listRuns(limit = 30) {
  return db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').all(limit);
}

export function getActivePersistentRuns() {
  return db.prepare("SELECT * FROM runs WHERE mode = 'persistent' AND status IN ('running', 'queued', 'paused')").all();
}

// Agent + persistent runs the alarm watchdog may resume (segment yield
// or isolate eviction). Chat is a single model call, never segmented.
export function getResumableRuns() {
  return db.prepare("SELECT * FROM runs WHERE mode IN ('agent', 'persistent') AND status IN ('running', 'queued')").all();
}

export function getActiveRunForConversation(conversationId) {
  return db.prepare("SELECT * FROM runs WHERE conversation_id = ? AND mode = 'persistent' AND status IN ('running', 'paused', 'queued') ORDER BY created_at DESC LIMIT 1")
    .get(conversationId);
}

export function getRunEventsAfter(runId, after = 0) {
  return listEvents(runId, after, 1000);
}

if (!currentAdapter()) startDatabasePersistence(rawDb);
