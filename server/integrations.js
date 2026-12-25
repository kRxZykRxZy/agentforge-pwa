import crypto from 'node:crypto';
import { db } from './db.js';

export const INTEGRATION_SECRETS = [
  ['SUPABASE_ACCESS_TOKEN','Supabase access token'],['SUPABASE_PROJECT_REF','Supabase project ref'],
  ['CLOUDFLARE_API_TOKEN','Cloudflare API token'],['CLOUDFLARE_ACCOUNT_ID','Cloudflare account ID'],
  ['RENDER_API_KEY','Render API key'],['GITHUB_TOKEN','GitHub token'],
  ['FREEINFERENCE_API_KEY','FreeInference'],['DAYTONA_API_KEY','Daytona']
];
const keyMaterial = () => process.env.AGENTFORGE_INTERNAL_KEY || process.env.SESSION_SECRET || process.env.APP_PASSWORD || '';
const encKey = () => { const m=keyMaterial(); if(!m) throw new Error('Set AGENTFORGE_INTERNAL_KEY or SESSION_SECRET before saving encrypted secrets.'); return crypto.createHash('sha256').update('agentforge-secrets:'+m).digest(); };
export function encryptSecret(value){
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',encKey(),iv);
  const data=Buffer.concat([cipher.update(String(value),'utf8'),cipher.final()]);
  return {ciphertext:data.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64')};
}
export function decryptSecret(row){
  const decipher=crypto.createDecipheriv('aes-256-gcm',encKey(),Buffer.from(row.iv,'base64'));
  decipher.setAuthTag(Buffer.from(row.tag,'base64'));
  return Buffer.concat([decipher.update(Buffer.from(row.ciphertext,'base64')),decipher.final()]).toString('utf8');
}
export const validSecretName = n => /^[A-Z][A-Z0-9_]{1,80}$/.test(String(n||''));
export function saveEncryptedSecret(name,value){
  name=String(name||'').trim().toUpperCase();
  if(!validSecretName(name)) throw new Error('Secret name must be UPPER_SNAKE_CASE.');
  if(!String(value||'')) throw new Error('Secret value is required.');
  const e=encryptSecret(value), now=new Date().toISOString();
  db.prepare(`INSERT INTO encrypted_secrets(name,ciphertext,iv,tag,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,tag=excluded.tag,updated_at=excluded.updated_at`)
    .run(name,e.ciphertext,e.iv,e.tag,now);
  process.env[name]=String(value);
  return {name,configured:true,source:'encrypted',updatedAt:now};
}
export function deleteEncryptedSecret(name){
  name=String(name||'').trim().toUpperCase();
  const r=db.prepare('DELETE FROM encrypted_secrets WHERE name=?').run(name);
  return {name,deleted:Boolean(r.changes)};
}
export function loadEncryptedSecrets(){
  let rows=[]; try{rows=db.prepare('SELECT * FROM encrypted_secrets').all();}catch{return 0;}
  let n=0; for(const row of rows){ try{process.env[row.name]=decryptSecret(row);n++;}catch(e){console.error('Could not decrypt secret',row.name,e.message);} }
  if(n) console.log(`Loaded ${n} encrypted integration secret(s).`);
  return n;
}
export function integrationSecretStatus(){
  let saved=new Map(); try{saved=new Map(db.prepare('SELECT name,updated_at FROM encrypted_secrets').all().map(r=>[r.name,r.updated_at]));}catch{}
  const known=new Map(INTEGRATION_SECRETS);
  for(const name of saved.keys()) if(!known.has(name)) known.set(name,name);
  return [...known].map(([name,label])=>({name,label,configured:Boolean(process.env[name]),source:saved.has(name)?'encrypted':process.env[name]?'environment':null,updatedAt:saved.get(name)||null,masked:process.env[name]?'••••••••':null}));
}
const need=(name)=>{const v=process.env[name];if(!v)throw new Error(`${name} is not configured. Add it in Tools > Secrets.`);return v;};
async function api(url,{method='GET',headers={},body,signal}={}){
  const res=await fetch(url,{method,headers:{accept:'application/json',...(body!==undefined?{'content-type':'application/json'}:{}),...headers},body:body!==undefined?JSON.stringify(body):undefined,signal:signal||AbortSignal.timeout(30000)});
  const text=await res.text(); let data; try{data=text?JSON.parse(text):null;}catch{data=text.slice(0,20000);}
  if(!res.ok) throw new Error(`${method} ${new URL(url).pathname} failed (${res.status}): ${typeof data==='string'?data:JSON.stringify(data).slice(0,800)}`);
  return data;
}
const enc=encodeURIComponent;
function redact(v){
  if(Array.isArray(v))return v.map(redact);
  if(v&&typeof v==='object'){const o={};for(const[k,val]of Object.entries(v))o[k]=/token|secret|password|api[_-]?key|authorization/i.test(k)?'••••••••':redact(val);return o;}
  return v;
}
export async function integrationAction(provider,action,p={},signal){
  p=p&&typeof p==='object'?p:{};
  let out;
  if(provider==='supabase'){
    const h={authorization:`Bearer ${need('SUPABASE_ACCESS_TOKEN')}`}, base='https://api.supabase.com/v1';
    const ref=p.project_ref||p.ref||process.env.SUPABASE_PROJECT_REF;
    if(action==='test'||action==='list_projects') out=await api(`${base}/projects`,{headers:h,signal});
    else if(action==='get_project') out=await api(`${base}/projects/${enc(ref)}`,{headers:h,signal});
    else if(action==='list_functions') out=await api(`${base}/projects/${enc(ref)}/functions`,{headers:h,signal});
    else if(action==='list_secrets') out=(await api(`${base}/projects/${enc(ref)}/secrets`,{headers:h,signal})).map(s=>({name:s.name,updated_at:s.updated_at}));
    else if(action==='set_secret') out=await api(`${base}/projects/${enc(ref)}/secrets`,{method:'POST',headers:h,body:[{name:p.name,value:p.value}],signal});
    else if(action==='delete_secret') out=await api(`${base}/projects/${enc(ref)}/secrets`,{method:'DELETE',headers:h,body:[p.name],signal});
    else if(action==='logs') out=await api(`${base}/projects/${enc(ref)}/analytics/endpoints/logs.all?iso_timestamp_start=${enc(p.start||new Date(Date.now()-3600e3).toISOString())}&iso_timestamp_end=${enc(p.end||new Date().toISOString())}`,{headers:h,signal});
    else if(action==='deploy_function') throw new Error('Deploy Edge Functions from sandbox with Supabase CLI using SUPABASE_ACCESS_TOKEN, or use list_functions/set_secret here.');
    else throw new Error('Unknown Supabase action: '+action);
  } else if(provider==='cloudflare'){
    const h={authorization:`Bearer ${need('CLOUDFLARE_API_TOKEN')}`}, base='https://api.cloudflare.com/client/v4';
    const acct=p.account_id||process.env.CLOUDFLARE_ACCOUNT_ID, proj=p.project||p.project_name;
    if(action==='test') out=await api(`${base}/user/tokens/verify`,{headers:h,signal});
    else if(action==='list_accounts') out=await api(`${base}/accounts`,{headers:h,signal});
    else if(action==='list_projects') out=await api(`${base}/accounts/${enc(acct)}/pages/projects`,{headers:h,signal});
    else if(action==='get_project') out=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}`,{headers:h,signal});
    else if(action==='list_deployments') out=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}/deployments`,{headers:h,signal});
    else if(action==='deploy') out=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}/deployments`,{method:'POST',headers:h,body:{branch:p.branch||'main'},signal});
    else if(action==='logs') out=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}/deployments/${enc(p.deployment_id)}/history/logs`,{headers:h,signal});
    else if(action==='set_env'){
      const cur=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}`,{headers:h,signal});
      const cfg=cur.result?.deployment_configs||{}; const env=p.environment||'production';
      cfg[env]=cfg[env]||{}; cfg[env].env_vars={...(cfg[env].env_vars||{}),[p.name]:{value:p.value}};
      out=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}`,{method:'PATCH',headers:h,body:{deployment_configs:cfg},signal});
    }
    else if(action==='list_env'){const cur=await api(`${base}/accounts/${enc(acct)}/pages/projects/${enc(proj)}`,{headers:h,signal});out=Object.fromEntries(Object.entries(cur.result?.deployment_configs||{}).map(([e,c])=>[e,Object.keys(c.env_vars||{})]));}
    else throw new Error('Unknown Cloudflare action: '+action);
  } else if(provider==='render'){
    const h={authorization:`Bearer ${need('RENDER_API_KEY')}`}, base='https://api.render.com/v1', svc=p.service_id;
    if(action==='test'||action==='list_services') out=await api(`${base}/services?limit=100`,{headers:h,signal});
    else if(action==='get_service') out=await api(`${base}/services/${enc(svc)}`,{headers:h,signal});
    else if(action==='list_deploys') out=await api(`${base}/services/${enc(svc)}/deploys?limit=20`,{headers:h,signal});
    else if(action==='deploy') out=await api(`${base}/services/${enc(svc)}/deploys`,{method:'POST',headers:h,body:{clearCache:p.clear_cache?'clear':'do_not_clear'},signal});
    else if(action==='logs') out=await api(`${base}/logs?resource=${enc(svc)}&limit=${Math.min(200,Number(p.limit)||100)}`,{headers:h,signal});
    else if(action==='list_env') out=(await api(`${base}/services/${enc(svc)}/env-vars`,{headers:h,signal})).map(x=>({key:x.envVar?.key||x.key}));
    else if(action==='set_env') out=await api(`${base}/services/${enc(svc)}/env-vars/${enc(p.name)}`,{method:'PUT',headers:h,body:{value:p.value},signal});
    else if(action==='delete_env') out=await api(`${base}/services/${enc(svc)}/env-vars/${enc(p.name)}`,{method:'DELETE',headers:h,signal});
    else throw new Error('Unknown Render action: '+action);
  } else if(provider==='github'){
    const h={authorization:`Bearer ${need('GITHUB_TOKEN')}`,'x-github-api-version':'2022-11-28'}, base='https://api.github.com';
    const repo=p.repo||''; const [owner,name]=repo.split('/');
    if(action==='test') out=await api(`${base}/user`,{headers:h,signal});
    else if(action==='list_repos') out=await api(`${base}/user/repos?per_page=100&sort=updated`,{headers:h,signal});
    else if(action==='get_repo') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}`,{headers:h,signal});
    else if(action==='list_prs') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}/pulls?state=${enc(p.state||'open')}&per_page=50`,{headers:h,signal});
    else if(action==='create_pr') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}/pulls`,{method:'POST',headers:h,body:{title:p.title,head:p.head,base:p.base||'main',body:p.body||''},signal});
    else if(action==='list_ci'||action==='list_runs') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}/actions/runs?per_page=30`,{headers:h,signal});
    else if(action==='rerun_ci') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}/actions/runs/${enc(p.run_id)}/rerun`,{method:'POST',headers:h,body:{},signal});
    else if(action==='logs') out=await api(`${base}/repos/${enc(owner)}/${enc(name)}/actions/runs/${enc(p.run_id)}/logs`,{headers:h,signal});
    else throw new Error('Unknown GitHub action: '+action);
  } else throw new Error('Unknown provider: '+provider);
  return redact(out);
}
