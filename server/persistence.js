import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const endpoint = (process.env.SUPABASE_STATE_ENDPOINT || '').replace(/\/$/, '');
const internalKey = process.env.AGENTFORGE_INTERNAL_KEY || '';
const bucketReady = Boolean(endpoint && internalKey);
let activeDb = null;
let dbTimer = null;
let dbBusy = false;
let dbAgain = false;

async function remoteFile(kind, method = 'GET', body = undefined, contentType = 'application/octet-stream') {
  if (!bucketReady) return null;
  const response = await fetch(`${endpoint}?kind=${encodeURIComponent(kind)}`, {
    method,
    headers: { 'x-agentforge-internal': internalKey, 'content-type': contentType },
    body,
    signal: AbortSignal.timeout(60000)
  });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    throw new Error(`Supabase state ${method.toLowerCase()} failed (${response.status}): ${detail}`);
  }
  return method === 'GET' ? Buffer.from(await response.arrayBuffer()) : true;
}

export async function restoreDatabaseSnapshot(dbPath) {
  if (!bucketReady) return false;
  try {
    const data = await remoteFile('db');
    if (!data?.length) return false;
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
  if (!activeDb || !bucketReady) return;
  if (dbBusy) { dbAgain = true; return; }
  dbBusy = true;
  const file = path.join(os.tmpdir(), `agentforge-db-${process.pid}.sqlite`);
  try {
    await activeDb.backup(file);
    const data = await fs.readFile(file);
    await remoteFile('db', 'PUT', data);
  } catch (error) {
    console.error('Supabase database snapshot failed:', error.message);
  } finally {
    await fs.rm(file, { force: true }).catch(() => undefined);
    dbBusy = false;
    if (dbAgain) { dbAgain = false; scheduleDatabaseSnapshot(); }
  }
}

export function startDatabasePersistence(database) {
  activeDb = database;
  if (!bucketReady) {
    console.warn('Supabase state backup is disabled: SUPABASE_STATE_ENDPOINT or AGENTFORGE_INTERNAL_KEY is missing.');
    return;
  }
  scheduleDatabaseSnapshot(1500);
  const interval = setInterval(() => scheduleDatabaseSnapshot(0), 15000);
  interval.unref?.();
}

export function scheduleDatabaseSnapshot(delay = 1200) {
  if (!bucketReady || !activeDb) return;
  clearTimeout(dbTimer);
  dbTimer = setTimeout(() => { void uploadDatabaseSnapshot(); }, delay);
  dbTimer.unref?.();
}

