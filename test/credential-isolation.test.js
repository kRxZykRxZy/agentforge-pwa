import test from 'node:test'; import assert from 'node:assert/strict';
process.env.AGENTFORGE_INTERNAL_KEY='test-internal-key';
const {maskSecretValues,buildSecretCommand}=await import('../server/daytona.js');
const {TOOL_DEFINITIONS,parseRepoSlug,buildGithubPushCommand,buildCloudflareDeployCommand}=await import('../server/tools.js');

test('secret values masked incl URL-encoded',()=>{
  const s={GITHUB_TOKEN:'ghp_secret/value123'};
  const out=maskSecretValues('a ghp_secret/value123 b ghp_secret%2Fvalue123 c',s);
  assert.equal(out.includes('ghp_secret'),false);
  assert.ok(out.includes('••••••••'));
});
test('secret command is one subshell, quoted',()=>{
  const cmd=buildSecretCommand('git push x',{GITHUB_TOKEN:"tok'en123",BAD_NAME:'x',lower:'y'});
  assert.ok(cmd.startsWith('( export GITHUB_TOKEN='));
  assert.ok(cmd.includes("tok'\\''en123"));
  assert.equal(cmd.includes('lower'),false);
  assert.ok(cmd.endsWith(')'));
});
test('github push command token only via env, clean remote',()=>{
  const cmd=buildGithubPushCommand({owner:'kRxZykRxZy',name:'actr',branch:'main',commitMessage:'ship it'});
  assert.ok(cmd.includes('remote add origin \'https://github.com/kRxZykRxZy/actr.git\''));
  assert.ok(cmd.includes('"https://x-access-token:${GITHUB_TOKEN}@github.com')); // double quotes so token expands
  assert.equal(/ghp_|github_pat_/.test(cmd),false);
  assert.deepEqual(parseRepoSlug('kRxZykRxZy/actr.git'),{owner:'kRxZykRxZy',name:'actr'});
  assert.throws(()=>parseRepoSlug('actr'));
});
test('cloudflare deploy command validates project/dir',()=>{
  const cmd=buildCloudflareDeployCommand({project:'actr',directory:'web/dist'});
  assert.ok(cmd.includes('wrangler@4 pages deploy'));
  assert.ok(cmd.includes("--project-name 'actr'"));
  assert.equal(cmd.includes('CLOUDFLARE_API_TOKEN='),false);
  assert.throws(()=>buildCloudflareDeployCommand({project:'ACTR!'}));
  assert.throws(()=>buildCloudflareDeployCommand({project:'actr',directory:'../etc'}));
});
test('ship tools registered',()=>{
  const names=TOOL_DEFINITIONS.map(t=>t.function.name);
  for(const n of ['github_push','cloudflare_deploy']) assert.ok(names.includes(n),n);
});
