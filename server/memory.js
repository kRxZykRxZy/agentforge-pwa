import crypto from 'node:crypto';
import { db } from './db.js';

// Persistent agent memory: a simple list of items (memories and skills)
// stored in SQLite, which is snapshotted to Supabase by persistence.js, so
// it survives Render restarts/redeploys and is shared across conversations.

const MAX_TITLE = 160;
const MAX_BODY = 20000;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/
];

export function normalizeMemoryKind(kind) {
  const value = String(kind || 'memory').trim().toLowerCase();
  if (value === 'skill' || value === 'skills') return 'skill';
  if (value === 'memory' || value === 'memories' || value === 'fact' || value === 'note') return 'memory';
  throw new Error('Memory kind must be "memory" or "skill".');
}

export function normalizeMemoryInput(input = {}) {
  const body = String(input.body ?? input.content ?? input.text ?? '').trim();
  if (!body) throw new Error('Memory content is required.');
  if (body.length > MAX_BODY) throw new Error(`Memory content exceeds ${MAX_BODY} characters.`);
  let title = String(input.title || '').trim().replace(/\s+/g, ' ');
  if (!title) title = body.split('\n').find(line => line.trim())?.trim().slice(0, MAX_TITLE) || 'Memory';
  if (title.length > MAX_TITLE) title = title.slice(0, MAX_TITLE);
  const rawTags = Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(',');
  const tags = [...new Set(rawTags.map(tag => String(tag).trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 20);
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(title) || pattern.test(body)) {
      throw new Error('Refusing to store what looks like a secret/API key in memory. Store credentials in Tools → Secrets instead.');
    }
  }
  return { kind: normalizeMemoryKind(input.kind), title, body, tags };
}

function publicItem(row) {
  if (!row) return null;
  let tags = [];
  try { tags = JSON.parse(row.tags_json || '[]'); } catch { tags = []; }
  return {
    id: row.id, kind: row.kind, title: row.title, body: row.body, tags,
    source: row.source || null, conversation_id: row.conversation_id || null,
    created_at: row.created_at, updated_at: row.updated_at
  };
}

const clampLimit = (limit, fallback = 50) => Math.max(1, Math.min(200, Math.floor(Number(limit) || fallback)));

export function addMemory(input = {}, { source = 'agent', conversationId = null } = {}) {
  const data = normalizeMemoryInput(input);
  const existing = db.prepare('SELECT * FROM memory_items WHERE kind = ? AND title = ? AND body = ? LIMIT 1')
    .get(data.kind, data.title, data.body);
  if (existing) return { item: publicItem(existing), duplicate: true };
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO memory_items (id, kind, title, body, tags_json, source, conversation_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, data.kind, data.title, data.body, JSON.stringify(data.tags), source, conversationId, now, now);
  return { item: publicItem(db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id)), duplicate: false };
}

export function listMemory({ kind = null, limit = 50, offset = 0 } = {}) {
  const normalizedKind = kind ? normalizeMemoryKind(kind) : null;
  const rows = normalizedKind
    ? db.prepare('SELECT * FROM memory_items WHERE kind = ? ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?')
      .all(normalizedKind, clampLimit(limit), Math.max(0, Math.floor(Number(offset) || 0)))
    : db.prepare('SELECT * FROM memory_items ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?')
      .all(clampLimit(limit), Math.max(0, Math.floor(Number(offset) || 0)));
  const total = normalizedKind
    ? db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE kind = ?').get(normalizedKind).n
    : db.prepare('SELECT COUNT(*) AS n FROM memory_items').get().n;
  return { items: rows.map(publicItem), total };
}

export function searchMemory(query, { kind = null, limit = 20 } = {}) {
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
  if (!terms.length) return listMemory({ kind, limit });
  const normalizedKind = kind ? normalizeMemoryKind(kind) : null;
  const rows = normalizedKind
    ? db.prepare('SELECT * FROM memory_items WHERE kind = ? ORDER BY updated_at DESC LIMIT 1000').all(normalizedKind)
    : db.prepare('SELECT * FROM memory_items ORDER BY updated_at DESC LIMIT 1000').all();
  const scored = [];
  for (const row of rows) {
    const item = publicItem(row);
    const title = item.title.toLowerCase();
    const body = item.body.toLowerCase();
    const tags = item.tags.join(' ');
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      let termScore = 0;
      if (title.includes(term)) termScore += 5;
      if (tags.includes(term)) termScore += 4;
      if (body.includes(term)) termScore += 1;
      if (termScore) matched += 1;
      score += termScore;
    }
    if (matched) scored.push({ item, score: score + matched * 3, matched });
  }
  scored.sort((a, b) => b.score - a.score || String(b.item.updated_at).localeCompare(String(a.item.updated_at)));
  return { items: scored.slice(0, clampLimit(limit, 20)).map(entry => entry.item), total: scored.length, query: String(query) };
}

export function readMemory(idOrTitle = null, { limit = 50 } = {}) {
  const key = String(idOrTitle || '').trim();
  if (!key) return listMemory({ limit });
  const byId = db.prepare('SELECT * FROM memory_items WHERE id = ?').get(key);
  if (byId) return { item: publicItem(byId) };
  const byTitle = db.prepare('SELECT * FROM memory_items WHERE LOWER(title) = LOWER(?) ORDER BY updated_at DESC LIMIT 1').get(key);
  if (byTitle) return { item: publicItem(byTitle) };
  const found = searchMemory(key, { limit: 5 });
  if (!found.items.length) throw new Error(`No memory item found for "${key.slice(0, 80)}". Use memory_search or memory_list.`);
  return { item: found.items[0], alternatives: found.items.slice(1) };
}

export function updateMemory(id, input = {}) {
  const row = db.prepare('SELECT * FROM memory_items WHERE id = ?').get(String(id || ''));
  if (!row) throw new Error('Memory item not found.');
  const current = publicItem(row);
  const data = normalizeMemoryInput({
    kind: input.kind ?? current.kind,
    title: input.title ?? current.title,
    body: input.body ?? input.content ?? current.body,
    tags: input.tags ?? current.tags
  });
  db.prepare('UPDATE memory_items SET kind = ?, title = ?, body = ?, tags_json = ?, updated_at = ? WHERE id = ?')
    .run(data.kind, data.title, data.body, JSON.stringify(data.tags), new Date().toISOString(), row.id);
  return { item: publicItem(db.prepare('SELECT * FROM memory_items WHERE id = ?').get(row.id)) };
}

export function deleteMemory(id) {
  const result = db.prepare('DELETE FROM memory_items WHERE id = ?').run(String(id || ''));
  if (!result.changes) throw new Error('Memory item not found.');
  return { deleted: true, id: String(id) };
}
