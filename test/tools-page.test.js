import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toolCatalog, secretStatus } from '../server/tools.js';
import { normalizeMcpServer, publicMcpServer, testMcpServer } from '../server/mcp.js';

test('tool catalog and secret status never expose values', () => {
  assert.ok(toolCatalog().some(tool => tool.name === 'shell_exec'));
  const secrets = secretStatus({ FREEINFERENCE_API_KEY: 'secret-value' });
  assert.equal(secrets.find(item => item.name === 'FREEINFERENCE_API_KEY').configured, true);
  assert.equal(JSON.stringify(secrets).includes('secret-value'), false);
});

test('MCP normalize/public/test', async () => {
  const data = normalizeMcpServer({ name: 'Docs', url: 'https://example.com/mcp', headers: '{"Authorization":"Bearer x"}' });
  assert.equal(data.enabled, 1);
  const pub = publicMcpServer({ id: '1', name: data.name, url: data.url, headers_json: JSON.stringify(data.headers), enabled: 1, last_tools_json: '[]' });
  assert.deepEqual(pub.headerNames, ['Authorization']);
  assert.equal(JSON.stringify(pub).includes('Bearer x'), false);
  let calls = 0;
  const result = await testMcpServer(data, async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26', serverInfo: { name: 'Docs' } } : { tools: [{ name: 'search', description: 'Search docs' }] } }) };
  });
  assert.equal(calls, 2);
  assert.equal(result.tools[0].name, 'search');
});

test('Tools page replaces Updates with required sub-tabs', () => {
  const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.equal(app.includes('>Updates</button>'), false);
  for (const label of ['Tools','Files','Terminal','Preview','Usage','Memory/Skills','GitHub','Secrets','MCPs']) assert.ok(app.includes(`'${label}'`), label);
});

test('new chats default to Chat mode', () => {
  const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes("useState<Mode>('chat')"));
  assert.ok(app.includes("body: JSON.stringify({ mode: 'chat' })"));
});
