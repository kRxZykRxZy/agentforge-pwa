import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
process.env.AGENTFORGE_INTERNAL_KEY='test-internal-key';
const {encryptSecret,decryptSecret,validSecretName,integrationSecretStatus}=await import('../server/integrations.js');
const {TOOL_DEFINITIONS,executeTool}=await import('../server/tools.js');
test('encrypted secrets roundtrip and masked status',()=>{
  const e=encryptSecret('super-secret-value'); assert.notEqual(e.ciphertext,'super-secret-value');
  assert.equal(decryptSecret(e),'super-secret-value'); assert.equal(validSecretName('GITHUB_TOKEN'),true); assert.equal(validSecretName('bad-name'),false);
  process.env.GITHUB_TOKEN='super-secret-value';
  const s=integrationSecretStatus().find(x=>x.name==='GITHUB_TOKEN');
  assert.equal(s.configured,true); assert.equal(JSON.stringify(s).includes('super-secret-value'),false);
});
test('integration agent tools exist',()=>{
  const names=TOOL_DEFINITIONS.map(t=>t.function.name);
  for(const n of ['supabase_api','cloudflare_pages_api','render_api','github_api']) assert.ok(names.includes(n),n);
});
test('tools subtabs include providers',()=>{
  const app=fs.readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
  for(const x of ['Supabase','Cloudflare','Render','Save encrypted','integrationAction']) assert.ok(app.includes(x)||fs.readFileSync(new URL('../server/index.js',import.meta.url),'utf8').includes(x),x);
});
