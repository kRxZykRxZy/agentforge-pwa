// AgentForge on Cloudflare Workers.
// - Static PWA assets are served by Workers Static Assets (dist/).
// - /api/* and /ws go to a single Durable Object ("main") that holds the
//   SQLite state (ctx.storage.sql), the FreeInference FIFO queue and all
//   background runs — the same single-instance model as the Node host.
// - Durable state is snapshotted to private Supabase Storage
//   (kind=db-json via the agentforge-state Edge Function), restored into
//   an empty DO on first use. Supabase stays the durable copy.
// - A DO alarm acts as watchdog: resumes persistent runs after isolate
//   eviction and flushes the Supabase snapshot.
import { DurableObject } from 'cloudflare:workers';
import { ASSETS } from './assets.generated.js';
import { fetchJsonSnapshot, uploadJsonSnapshot, SNAPSHOT_TABLES, supabaseStateReady } from '../server/persistence.js';
import { installSubrequestCounting, withSubrequestBudget } from '../server/subrequest-budget.js';

// Count every outbound fetch against the current invocation's budget
// context so agent runs can yield before Cloudflare's per-invocation
// subrequest ceiling ("Too many subrequests by single Worker
// invocation") and resume via alarm with a fresh budget.
installSubrequestCounting();

function createSqlAdapter(ctx, onWrite) {
  const sql = ctx.storage.sql;
  return {
    open: true,
    onWrite,
    pragma() { return []; },
    exec(statement) {
      for (const part of String(statement).split(/;\s*\n/)) {
        const trimmed = part.trim();
        if (trimmed) sql.exec(trimmed);
      }
    },
    prepare(query) {
      return {
        get(...params) {
          const rows = [...sql.exec(query, ...params)];
          return rows[0];
        },
        all(...params) {
          return [...sql.exec(query, ...params)];
        },
        run(...params) {
          const cursor = sql.exec(query, ...params);
          let lastInsertRowid = 0;
          try {
            const row = [...sql.exec('SELECT last_insert_rowid() AS id')][0];
            lastInsertRowid = Number(row?.id || 0);
          } catch { /* not an insert */ }
          return { changes: cursor.rowsWritten || 0, lastInsertRowid };
        }
      };
    }
  };
}

export class AgentForge extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.snapshotDirty = false;
    this.snapshotTimer = null;
    // Segment-yield hook: agent loop asks for a near-immediate alarm so
    // the run resumes in a fresh invocation with a fresh budget.
    globalThis.__AGENTFORGE_SCHEDULE_ALARM__ = (delayMs) => { void this.scheduleAlarm(delayMs); };
    this.ready = withSubrequestBudget(() => this.init());
  }

  async ensureReady() {
    try {
      await this.ready;
    } catch (error) {
      // A failed boot must not poison this instance forever.
      console.error('AgentForge boot failed, retrying:', error?.message || error);
      this.ready = withSubrequestBudget(() => this.init());
      await this.ready;
    }
  }

  async init() {
    // Expose Worker vars/secrets to the shared server modules, which read
    // process.env (nodejs_compat also populates it; this is belt+braces
    // and picks up secrets saved later via Tools > Secrets).
    for (const [key, value] of Object.entries(this.env)) {
      // Always refresh: cached module/process state can hold stale secrets
      // from a previous DO instance or pre-secret deployment.
      if (typeof value === 'string') process.env[key] = value;
    }
    globalThis.__AGENTFORGE_DB_ADAPTER__ = createSqlAdapter(this.ctx, () => this.markSnapshotDirty());
    this.app = await import('./app.js');
    this.app.ensureSchema();
    await this.restoreFromSupabase();
    // Sockets accepted via ctx.acceptWebSocket survive eviction, but their
    // in-memory event listeners do not. Re-attach + replay missed events,
    // otherwise live updates silently stop ("connection interrupted").
    try { this.app.restoreLiveSockets(this.ctx.getWebSockets()); } catch { /* no hibernated sockets */ }
    this.app.bootBackground();
    await this.scheduleAlarm();
  }

  async restoreFromSupabase() {
    if (!supabaseStateReady()) return;
    try {
      const sql = this.ctx.storage.sql;
      const existing = [...sql.exec('SELECT COUNT(*) AS n FROM conversations')][0]?.n || 0;
      if (existing > 0) return;
      const snapshot = await fetchJsonSnapshot();
      if (!snapshot?.tables) return;
      let restored = 0;
      this.ctx.storage.transactionSync(() => {
        for (const table of SNAPSHOT_TABLES) {
          const rows = snapshot.tables[table] || [];
          for (const row of rows) {
            const columns = Object.keys(row).filter((c) => c !== 'rowid');
            if (!columns.length) continue;
            const placeholders = columns.map(() => '?').join(',');
            const withRowid = row.rowid !== undefined && table !== 'conversations';
            const cols = withRowid ? ['rowid', ...columns] : columns;
            const values = withRowid ? [row.rowid, ...columns.map((c) => row[c])] : columns.map((c) => row[c]);
            sql.exec(
              `INSERT OR IGNORE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
              ...values
            );
            restored += 1;
          }
        }
      });
      if (restored) console.log(`Restored ${restored} rows from Supabase snapshot.`);
    } catch (error) {
      console.error('Supabase snapshot restore failed:', error?.message || error);
    }
  }

  markSnapshotDirty() {
    if (!supabaseStateReady()) return;
    this.snapshotDirty = true;
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.ctx.waitUntil(this.flushSnapshot());
    }, 15000);
  }

  async flushSnapshot() {
    if (!this.snapshotDirty || !supabaseStateReady()) return;
    this.snapshotDirty = false;
    try {
      const sql = this.ctx.storage.sql;
      const tables = {};
      for (const table of SNAPSHOT_TABLES) {
        tables[table] = [...sql.exec(`SELECT rowid, * FROM ${table}`)];
      }
      await uploadJsonSnapshot({ version: 1, savedAt: new Date().toISOString(), tables });
    } catch (error) {
      this.snapshotDirty = true;
      console.error('Supabase snapshot upload failed:', error?.message || error);
    }
  }

  async scheduleAlarm(delayMs = 30000) {
    try {
      const current = await this.ctx.storage.getAlarm();
      const next = Date.now() + Math.max(0, delayMs);
      if (!current || current > next) await this.ctx.storage.setAlarm(next);
    } catch { /* alarms unavailable in some local modes */ }
  }

  async alarm() {
    // Fresh invocation = fresh subrequest budget for resumed segments.
    return withSubrequestBudget(async () => {
    try {
      await this.ensureReady();
      const segments = this.app.watchdog();
      // Keep this invocation alive for the resumed segments; their
      // fetches are charged to this alarm's budget context.
      if (segments?.length) this.ctx.waitUntil(Promise.allSettled(segments));
      await this.flushSnapshot();
    } catch (error) {
      console.error('AgentForge watchdog failed:', error?.message || error);
    }
    // Keep the watchdog alive while runs are active; otherwise check
    // every 5 minutes (idle sandbox auto-pause + snapshot flush).
    let active = 0;
    try {
      active = [...this.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS n FROM runs WHERE status IN ('running','queued','paused')")][0]?.n || 0;
    } catch { /* table may not exist yet */ }
    await this.ctx.storage.setAlarm(Date.now() + (active ? 30000 : 5 * 60 * 1000));
    });
  }

  async fetch(request) {
    try {
      return await withSubrequestBudget(() => this.handleFetch(request));
    } catch (error) {
      // Never surface an opaque Worker 1101 for an app/DO failure.
      console.error('AgentForge request failed:', error?.stack || error?.message || error);
      return Response.json(
        { error: 'AgentForge backend error.', detail: String(error?.message || error).slice(0, 500) },
        { status: 500, headers: { 'cache-control': 'no-store' } }
      );
    }
  }

  async handleFetch(request) {
    await this.ensureReady();
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade.', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      await this.app.handleWebSocket(server, request);
      return new Response(null, { status: 101, webSocket: client });
    }
    return this.app.handleRequest(request, {
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      scheduleAlarm: () => { void this.scheduleAlarm(); }
    });
  }

  // Hibernation API: sockets accepted via ctx.acceptWebSocket deliver
  // messages here after eviction. Handle subscribe/ping in place —
  // re-attach listeners and replay — instead of closing the socket and
  // forcing the client through a reconnect banner.
  async webSocketMessage(socket, message) {
    await withSubrequestBudget(async () => {
      await this.ensureReady();
      this.app.handleLiveSocketMessage(socket, message);
    });
  }
  async webSocketClose(socket) { try { this.app?.detachLiveSocket(socket); } catch { /* ignore */ } }
  async webSocketError(socket) { try { this.app?.detachLiveSocket(socket); } catch { /* ignore */ } }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
      const stub = env.AGENTFORGE.getByName('main');
      return stub.fetch(request);
    }
    // Static PWA assets: Workers Static Assets when bound, otherwise the
    // embedded copy (connector/API deploys without an assets upload).
    if (env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      if (assetResponse.status !== 404) return assetResponse;
      return env.ASSETS.fetch(new Request(new URL('/', url), request));
    }
    const asset = ASSETS[url.pathname] || ASSETS['/index.html'];
    const bytes = Uint8Array.from(atob(asset.body), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: {
      'content-type': asset.type,
      'cache-control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
    } });
  }
};
