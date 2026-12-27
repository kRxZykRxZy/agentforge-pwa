import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentforge-memory-')), 'test.sqlite');
process.env.SUPABASE_STATE_ENDPOINT = '';
process.env.AGENTFORGE_INTERNAL_KEY = '';

const { applyUnifiedDiff, parseUnifiedDiff } = await import('../server/edit-file.js');
const memory = await import('../server/memory.js');
const { TOOL_DEFINITIONS, executeTool, toolCatalog } = await import('../server/tools.js');

test('edit_file applies a unified diff with context', () => {
  const result = applyUnifiedDiff('const a = 1;\nconst b = 2;\nconst c = 4;\n',
    '@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;');
  assert.equal(result.content, 'const a = 1;\nconst b = 3;\nconst c = 4;\n');
  assert.deepEqual([result.hunks, result.additions, result.deletions], [1, 1, 1]);
});

test('edit_file applies multiple hunks and file headers', () => {
  const original = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].join('\n') + '\n';
  const diff = [
    '--- a/file.txt', '+++ b/file.txt',
    '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three',
    '@@ -5,3 +5,4 @@', ' five', ' six', '+six-and-a-half', ' seven'
  ].join('\n');
  const result = applyUnifiedDiff(original, diff);
  assert.equal(result.content, 'one\nTWO\nthree\nfour\nfive\nsix\nsix-and-a-half\nseven\n');
  assert.equal(result.hunks, 2);
});

test('edit_file relocates a unique hunk with stale line numbers', () => {
  const result = applyUnifiedDiff('a\nb\nc\nd\n', '@@ -1,2 +1,2 @@\n c\n-d\n+D');
  assert.equal(result.content, 'a\nb\nc\nD\n');
});

test('edit_file refuses missing or ambiguous context', () => {
  assert.throws(() => applyUnifiedDiff('a\nb\n', '@@ -1,1 +1,1 @@\n-missing\n+new'), /does not apply/);
  assert.throws(() => applyUnifiedDiff('x\nx\n', '@@ -9,1 +9,1 @@\n-x\n+y'), /ambiguous/);
  assert.throws(() => parseUnifiedDiff('not a diff'), /Invalid diff/);
});

test('edit_file ignores wrong hunk header counts and infers them', () => {
  // Regression: "@@ -349,6 +349,16 @@: header counts do not match the
  // 8 old / 17 new lines in the hunk" kept failing real edits.
  const original = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
  const diff = [
    '@@ -3,6 +3,16 @@',
    ' line3', ' line4', '-line5', '+LINE5', '+extra1', '+extra2',
    ' line6', ' line7', ' line8', ' line9', ' line10'
  ].join('\n');
  const [hunk] = parseUnifiedDiff(diff);
  assert.deepEqual([hunk.oldCount, hunk.newCount], [8, 10]);
  assert.equal(applyUnifiedDiff(original, diff).content,
    'line1\nline2\nline3\nline4\nLINE5\nextra1\nextra2\nline6\nline7\nline8\nline9\nline10\n');
  // Counts omitted / closing @@ omitted / stale starts all fine.
  assert.equal(applyUnifiedDiff('a\nb\nc\n', '@@ -99 +99\n b\n-c\n+C').content, 'a\nb\nC\n');
  assert.equal(applyUnifiedDiff('a\nb\nc\n', '@@ -2,1 +2,1 @@ func()\n-b\n+B').content, 'a\nB\nc\n');
});

test('edit_file accepts dropped context spaces, headerless diffs, trailing newline', () => {
  assert.equal(applyUnifiedDiff('a\nb\nc\n', '@@ -1,3 +1,3 @@\na\n-b\n+B\nc\n').content, 'a\nB\nc\n');
  assert.equal(applyUnifiedDiff('a\nb\nc\n', '-b\n+B').content, 'a\nB\nc\n');
  assert.equal(applyUnifiedDiff('a\n\nc\n', '@@ -1,3 +1,3 @@\n a\n\n-c\n+C\n').content, 'a\n\nC\n');
});

test('edit_file preserves CRLF and no-final-newline', () => {
  assert.equal(applyUnifiedDiff('a\r\nb\r\n', '@@ -1,2 +1,2 @@\n a\n-b\n+B').content, 'a\r\nB\r\n');
  assert.equal(applyUnifiedDiff('a\nb', '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+B\n\\ No newline at end of file').content, 'a\nB');
  assert.equal(applyUnifiedDiff('', '@@ -0,0 +1,2 @@\n+hello\n+world').content, 'hello\nworld\n');
});

test('memory is a persistent list: add, list, search, read, update, delete', () => {
  const added = memory.addMemory({ title: 'Deploy target', content: 'Ship AgentForge to Render', tags: ['deploy', 'render'] }, { source: 'test' });
  assert.equal(added.duplicate, false);
  assert.equal(added.item.kind, 'memory');
  const duplicate = memory.addMemory({ title: 'Deploy target', content: 'Ship AgentForge to Render' });
  assert.equal(duplicate.duplicate, true);
  memory.addMemory({ kind: 'skill', title: 'Release checklist', content: 'Run tests, push, verify live bundle', tags: 'release' });

  const list = memory.listMemory();
  assert.equal(list.total, 2);
  assert.equal(list.items.length, 2);
  assert.equal(memory.listMemory({ kind: 'skill' }).items[0].title, 'Release checklist');

  const found = memory.searchMemory('render deploy');
  assert.equal(found.items[0].title, 'Deploy target');
  assert.equal(memory.readMemory(added.item.id).item.body, 'Ship AgentForge to Render');
  assert.equal(memory.readMemory('Release checklist').item.kind, 'skill');
  assert.equal(memory.readMemory().items.length, 2);

  const updated = memory.updateMemory(added.item.id, { body: 'Ship AgentForge to Render main branch' });
  assert.match(updated.item.body, /main branch/);
  assert.equal(memory.deleteMemory(added.item.id).deleted, true);
  assert.equal(memory.listMemory().total, 1);
});

test('memory rejects secrets and empty content', () => {
  assert.throws(() => memory.addMemory({ content: 'key is sk-1234567890abcdefghijklmnop' }), /secret/);
  assert.throws(() => memory.addMemory({ content: '   ' }), /required/);
});

test('agent tools include edit_file and memory tools, memory works without sandbox', async () => {
  const names = TOOL_DEFINITIONS.map(tool => tool.function.name);
  for (const name of ['edit_file', 'memory_add', 'memory_read', 'memory_search', 'memory_list']) {
    assert.ok(names.includes(name), name);
    assert.ok(toolCatalog().some(tool => tool.name === name), name);
  }
  const edit = TOOL_DEFINITIONS.find(tool => tool.function.name === 'edit_file');
  assert.deepEqual(edit.function.parameters.required, ['path', 'diff']);
  const added = await executeTool('memory_add', { title: 'Tool memory', content: 'Added through the agent tool', tags: ['tool'] }, null, null, null);
  assert.equal(added.item.title, 'Tool memory');
  const searched = await executeTool('memory_search', { query: 'agent tool' }, null, null, null);
  assert.ok(searched.items.some(item => item.title === 'Tool memory'));
  const read = await executeTool('memory_read', {}, null, null, null);
  assert.ok(read.items.length >= 1);
});

test('memory API and UI list are wired', () => {
  const index = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  for (const route of ["app.get('/api/memory'", "app.post('/api/memory'", "app.delete('/api/memory/:id'"]) assert.ok(index.includes(route), route);
  for (const text of ['memory-list', 'Search memory', 'Add to memory', '/api/memory?limit=200', 'memoryMigrated']) assert.ok(app.includes(text), text);
  assert.equal(app.includes('Saved on this device'), false);
});
