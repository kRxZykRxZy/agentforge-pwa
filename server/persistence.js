// Durable state lives in private Supabase Storage via the agentforge-state
// Edge Function proxy (SUPABASE_STATE_ENDPOINT + AGENTFORGE_INTERNAL_KEY).
// Node/Render: the SQLite file is snapshotted as kind=db.
// Cloudflare Workers: the Durable Object SQLite tables are snapshotted as
// JSON (kind=db-json) and restored into an empty DO on first use, so
// Supabase remains the durable copy across both hosts.
const endpoint = () => (process.env.SUPABASE_STATE_ENDPOINT || '').replace(/\/$/, '');
const internalKey = () => process.env.AGENTFORGE_INTERNAL_KEY || '';
export const supabaseStateReady = () => Boolean(endpoint() && internalKey());

async function remoteFile(kind, method = 'GET', body = undefined, contentType = 'application/octet-stream') {
  if (!supabaseStateReady()) return null;
  const response = await fetch(`${endpoint()}?kind=${encodeURIComponent(kind)}`, {
    method,
    headers: { 'x-agentforge-internal': internalKey(), 'content-type': contentType },
    body,
    signal: AbortSignal.timeout(60000)
  });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    throw new Error(`Supabase state ${method.toLowerCase()} failed (${response.status}): ${detail}`);
  }
  return method === 'GET' ? new Uint8Array(await response.arrayBuffer()) : true;
}

export const SNAPSHOT_TABLES = [
  'conversations', 'messages', 'runs', 'events', 'context_compactions',
  'encrypted_secrets', 'mcp_servers', 'memory_items'
];

export async function fetchJsonSnapshot() {
  const data = await remoteFile('db-json');
  if (!data?.length) return null;
  try { return JSON.parse(new TextDecoder().decode(data)); } catch { return null; }
}

export async function uploadJsonSnapshot(snapshot) {
  if (!supabaseStateReady()) return false;
  await remoteFile('db-json', 'PUT', JSON.stringify(snapshot), 'application/json');
  return true;
}

// SQLite file snapshot (Node host only; fs loaded lazily so this module
// bundles for Workers).
let activeDb = null;
let dbTimer = null;
let dbBusy = false;
let dbAgain = false;

export async function restoreDatabaseSnapshot(dbPath) {
  if (!supabaseStateReady()) return false;
  try {
    const data = await remoteFile('db');
    if (!data?.length) return false;
    const fs = await import('node:fs/promises');
    const path = (await import('node:path')).default;
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    await fs.writeFile(dbPath, data);
    console.log(`Restored ${data.length} bytes of database state from Supabase Storage.`);
    return true;
  } catch (error) {
    console.error('Could not restore database from Supabase; starting with local state:', error.message);
    return false;
  }
}

async function uploadDatabaseSnapshot() {
  if (!activeDb || !supabaseStateReady()) return;
  if (dbBusy) { dbAgain = true; return; }
  dbBusy = true;
  try {
    const fs = await import('node:fs/promises');
    const path = (await import('node:path')).default;
    const os = (await import('node:os')).default;
    const file = path.join(os.tmpdir(), `agentforge-db-${process.pid}.sqlite`);
    try {
      await activeDb.backup(file);
      const data = await fs.readFile(file);
      await remoteFile('db', 'PUT', data);
    } finally {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    console.error('Supabase database snapshot failed:', error.message);
  } finally {
    dbBusy = false;
    if (dbAgain) { dbAgain = false; scheduleDatabaseSnapshot(); }
  }
}

export function startDatabasePersistence(database) {
  activeDb = database;
  if (!supabaseStateReady()) {
    console.warn('Supabase state backup is disabled: SUPABASE_STATE_ENDPOINT or AGENTFORGE_INTERNAL_KEY is missing.');
    return;
  }
  scheduleDatabaseSnapshot(1500);
  const interval = setInterval(() => scheduleDatabaseSnapshot(0), 15000);
  interval.unref?.();
}

export function scheduleDatabaseSnapshot(delay = 1200) {
  if (!supabaseStateReady() || !activeDb) return;
  clearTimeout(dbTimer);
  dbTimer = setTimeout(() => { void uploadDatabaseSnapshot(); }, delay);
  dbTimer.unref?.();
}
