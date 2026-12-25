import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

test('opening chats marks read persistently by message seq, no cycling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentforge-unread-'));
  const script = `
    import { createConversation, appendMessage, listConversations, markConversationRead } from './server/db.js';
    const chats = [createConversation('chat','A'), createConversation('chat','B'), createConversation('chat','C')];
    const msgs = chats.map((c,i) => appendMessage({ conversationId: c.id, role: 'assistant', content: 'hello '+i }));
    const before = listConversations(10).map(c => c.unread_count);
    const reads = chats.map(c => markConversationRead(c.id));
    // Simulate updated_at churn (sandbox/session/mode updates) after reading.
    const { db } = await import('./server/db.js');
    for (const c of chats) db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(new Date(Date.now()+60000).toISOString(), c.id);
    const after = listConversations(10);
    console.log(JSON.stringify({ before, reads, after: after.map(c => ({ unread_count: c.unread_count, last_read_message_id: c.last_read_message_id, last_message_id: c.last_message_id, last_read_seq: c.last_read_seq, last_message_seq: c.last_message_seq })) }));
  `;
  const { stdout } = await execFileAsync('node', ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, DATABASE_PATH: path.join(dir, 'test.sqlite'), SUPABASE_STATE_ENDPOINT: '', AGENTFORGE_INTERNAL_KEY: '' }
  });
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.deepEqual(result.before.sort(), [1, 1, 1]);
  assert.ok(result.reads.every(read => read.unread_count === 0 && read.last_read_message_id && read.last_read_seq > 0 && read.last_read_at));
  assert.ok(result.after.every(chat => chat.unread_count === 0 && chat.last_read_message_id === chat.last_message_id && chat.last_read_seq === chat.last_message_seq));
});
