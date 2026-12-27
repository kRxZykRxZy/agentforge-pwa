import test from 'node:test'; import assert from 'node:assert/strict';
process.env.AGENTFORGE_INTERNAL_KEY='test-internal-key';
const {blake3Hex,pagesAssetHash,buildPagesManifest,deployPagesDirect}=await import('../server/pages-deploy.js');
const {buildGithubPushCommand}=await import('../server/tools.js');

test('blake3 vectors incl multi-chunk',()=>{
  assert.equal(blake3Hex(''),'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  assert.equal(blake3Hex('abc'),'6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
  assert.equal(blake3Hex(new Uint8Array(5000)),'b3fabb88259a9ec91cf4512e0feb747f05ed18effc8e1ad75feed0b6b5a9ec7f');
});
test('github push token expands (double quotes, not single)',()=>{
  const cmd=buildGithubPushCommand({owner:'kRxZykRxZy',name:'actr'});
  assert.ok(cmd.includes('"https://x-access-token:${GITHUB_TOKEN}@github.com/kRxZykRxZy/actr.git"'),cmd);
  assert.equal(cmd.includes("'https://x-access-token:"),false);
});
test('manifest keys, hash format, special files excluded',()=>{
  const {manifest,assets,special}=buildPagesManifest([
    {path:'index.html',bytes:Buffer.from('<h1>hi</h1>')},
    {path:'assets/app.js',bytes:Buffer.from('x=1')},
    {path:'_headers',bytes:Buffer.from('/*\n  X: y')},
  ]);
  assert.deepEqual(Object.keys(manifest).sort(),['/assets/app.js','/index.html']);
  for(const h of Object.values(manifest)) assert.match(h,/^[0-9a-f]{32}$/);
  assert.equal(manifest['/index.html'],pagesAssetHash(Buffer.from('<h1>hi</h1>'),'index.html'));
  assert.ok(special._headers); assert.equal(assets.size,2);
});
test('direct upload flow: jwt assets + multipart plain manifest',async()=>{
  const calls=[];
  const fetchImpl=async(url,opts={})=>{
    calls.push({url:String(url),opts});
    const json=(result)=>({ok:true,status:200,text:async()=>JSON.stringify({success:true,result})});
    if(String(url).endsWith('/upload-token')) return json({jwt:'jwt123'});
    if(String(url).endsWith('/check-missing')) return json(JSON.parse(opts.body).hashes);
    if(String(url).endsWith('/deployments')) return json({id:'dep1',url:'https://abc.actr.pages.dev',aliases:['https://actr.pages.dev']});
    return json({});
  };
  const out=await deployPagesDirect({accountId:'acc',project:'actr',token:'tok',fetchImpl,
    files:[{path:'index.html',bytes:Buffer.from('hi')},{path:'_redirects',bytes:Buffer.from('/a /b')}]});
  assert.equal(out.url,'https://abc.actr.pages.dev'); assert.equal(out.file_count,1);
  const dep=calls.find(c=>c.url.endsWith('/deployments'));
  assert.ok(dep.opts.body instanceof FormData);
  const manifest=dep.opts.body.get('manifest');
  assert.equal(typeof manifest,'string'); // plain text, not Blob (8000096)
  assert.deepEqual(Object.keys(JSON.parse(manifest)),['/index.html']);
  assert.ok(dep.opts.body.get('_redirects') instanceof Blob);
  const upload=calls.find(c=>c.url.endsWith('/pages/assets/upload'));
  assert.equal(upload.opts.headers.authorization,'Bearer jwt123');
});
test('github REST sends User-Agent',async()=>{
  process.env.GITHUB_TOKEN='test-token';
  const {integrationAction}=await import('../server/integrations.js');
  const orig=globalThis.fetch; let seen;
  globalThis.fetch=async(url,opts)=>{seen={url,opts};return{ok:true,status:200,text:async()=>JSON.stringify({login:'kRxZykRxZy'})};};
  try{ await integrationAction('github','test',{}); } finally { globalThis.fetch=orig; }
  assert.equal(seen.opts.headers['user-agent'],'AgentForge/1.0');
  assert.equal(seen.opts.headers.accept,'application/vnd.github+json');
});
test('cloudflare_pages_api deploy without manifest/files errors clearly',async()=>{
  process.env.CLOUDFLARE_API_TOKEN='test-token'; process.env.CLOUDFLARE_ACCOUNT_ID='acc';
  const {integrationAction}=await import('../server/integrations.js');
  await assert.rejects(()=>integrationAction('cloudflare','deploy',{project:'actr'}),/manifest|files/);
});
