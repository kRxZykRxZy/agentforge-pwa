import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const endpoint = (process.env.SUPABASE_STATE_ENDPOINT || '').replace(/\/$/, '');
const internalKey = process.env.AGENTFORGE_INTERNAL_KEY || '';
const bucketReady = Boolean(endpoint && internalKey);
let activeDb = null;
let dbTimer = null;
let dbBusy = false;
let dbAgain = false;
let workspaceTimer = null;
let workspaceBusy = false;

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

export async function restoreWorkspaceSnapshot() {
  if (!bucketReady) return false;
  const workspace = path.resolve(process.env.AGENT_WORKSPACE || '/workspace');
  const archive = path.join(os.tmpdir(), `agentforge-workspace-${process.pid}.tar.gz`);
  try {
    const data = await remoteFile('workspace');
    if (!data?.length) return false;
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(archive, data);
    await execFileAsync('tar', ['-xzf', archive, '-C', workspace], { timeout: 120000 });
    console.log(`Restored ${data.length} bytes of workspace files from Supabase Storage.`);
    return true;
  } catch (error) {
    console.error('Could not restore workspace from Supabase:', error.message);
    return false;
  } finally {
    await fs.rm(archive, { force: true }).catch(() => undefined);
  }
}

async function uploadWorkspaceSnapshot() {
  if (!bucketReady || workspaceBusy) return;
  workspaceBusy = true;
  const workspace = path.resolve(process.env.AGENT_WORKSPACE || '/workspace');
  const archive = path.join(os.tmpdir(), `agentforge-workspace-${process.pid}.tar.gz`);
  try {
    await fs.mkdir(workspace, { recursive: true });
    await execFileAsync('tar', [
      '-czf', archive,
      '--exclude=node_modules', '--exclude=.git', '--exclude=.cache', '--exclude=dist',
      '--exclude=.env', '--exclude=.env.local', '--exclude=.env.production',
      '-C', workspace, '.'
    ], { timeout: 120000 });
    const data = await fs.readFile(archive);
    if (data.length > 40 * 1024 * 1024) throw new Error('Workspace archive exceeds 40 MB; remove generated/build files before syncing.');
    await remoteFile('workspace', 'PUT', data);
  } catch (error) {
    console.error('Supabase workspace snapshot failed:', error.message);
  } finally {
    await fs.rm(archive, { force: true }).catch(() => undefined);
    workspaceBusy = false;
  }
}

export function startWorkspacePersistence() {
  if (!bucketReady) return;
  const interval = setInterval(() => { void uploadWorkspaceSnapshot(); }, 30000);
  interval.unref?.();
  workspaceTimer = interval;
  const shutdown = () => { void uploadWorkspaceSnapshot(); void uploadDatabaseSnapshot(); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  void uploadWorkspaceSnapshot();
}
