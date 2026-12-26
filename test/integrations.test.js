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
test('cloudflare cleans token and resolves account id', async()=>{
  const {cleanToken,integrationAction}=await import('../server/integrations.js');
  assert.equal(cleanToken('  "Bearer abc def\n" '),'abcdef');
  process.env.CLOUDFLARE_API_TOKEN=' Bearer cf-token\n'; delete process.env.CLOUDFLARE_ACCOUNT_ID;
  const calls=[]; const orig=global.fetch;
  global.fetch=async(url,opts)=>{calls.push([String(url),opts.headers.authorization]);
    const body=String(url).endsWith('/accounts')?{success:true,result:[{id:'acct123',name:'Me'}]}:{success:true,result:[]};
    return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});};
  try{
    await integrationAction('cloudflare','list_projects',{account_id:'undefined'});
    assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID,'acct123');
    assert.ok(calls[1][0].includes('/accounts/acct123/pages/projects'));
    assert.ok(calls.every(c=>c[1]==='Bearer cf-token'));
  }finally{global.fetch=orig;}
});
test('github create_repo', async()=>{
  const {integrationAction}=await import('../server/integrations.js');
  process.env.GITHUB_TOKEN='"gh-token"';
  const orig=global.fetch; let seen;
  global.fetch=async(url,opts)=>{seen=[String(url),opts];return new Response(JSON.stringify({full_name:'kRxZykRxZy/actr',html_url:'https://github.com/kRxZykRxZy/actr'}),{status:201,headers:{'content-type':'application/json'}});};
  try{
    const out=await integrationAction('github','create_repo',{name:'actr',private:false});
    assert.equal(out.full_name,'kRxZykRxZy/actr');
    assert.equal(seen[0],'https://api.github.com/user/repos');
    assert.equal(seen[1].headers.authorization,'Bearer gh-token');
    assert.equal(JSON.parse(seen[1].body).auto_init,false);
  }finally{global.fetch=orig;}
});
