// Cloudflare Pages Direct Upload, server-side (no wrangler, no sandbox
// network reachability needed). Asset hashes must match wrangler exactly:
// blake3(base64(bytes) + extension-without-dot).hex.slice(0,32), manifest
// keys start with '/', _headers/_redirects/_routes.json are multipart file
// parts (not assets), manifest is a plain-text multipart field.

const IV = [0x6A09E667,0xBB67AE85,0x3C6EF372,0xA54FF53A,0x510E527F,0x9B05688C,0x1F83D9AB,0x5BE0CD19];
const MSG_PERM = [2,6,3,10,7,0,4,13,1,11,12,5,9,14,15,8];
const CHUNK_START = 1, CHUNK_END = 2, PARENT = 4, ROOT = 8;
const rotr = (x,n) => (x>>>n) | (x<<(32-n));
function g(state,a,b,c,d,x,y){
  state[a]=(state[a]+state[b]+x)|0; state[d]=rotr(state[d]^state[a],16);
  state[c]=(state[c]+state[d])|0; state[b]=rotr(state[b]^state[c],12);
  state[a]=(state[a]+state[b]+y)|0; state[d]=rotr(state[d]^state[a],8);
  state[c]=(state[c]+state[d])|0; state[b]=rotr(state[b]^state[c],7);
}
function compress(cv, blockWords, counter, blockLen, flags){
  const state=[...cv,...IV.slice(0,4),counter|0,Math.floor(counter/2**32)|0,blockLen|0,flags|0];
  let m=[...blockWords];
  for(let round=0;round<7;round++){
    g(state,0,4,8,12,m[0],m[1]); g(state,1,5,9,13,m[2],m[3]);
    g(state,2,6,10,14,m[4],m[5]); g(state,3,7,11,15,m[6],m[7]);
    g(state,0,5,10,15,m[8],m[9]); g(state,1,6,11,12,m[10],m[11]);
    g(state,2,7,8,13,m[12],m[13]); g(state,3,4,9,14,m[14],m[15]);
    m=MSG_PERM.map(i=>m[i]);
  }
  const out=new Array(16);
  for(let i=0;i<8;i++){ out[i]=state[i]^state[i+8]; out[i+8]=state[i+8]^cv[i]; }
  return out;
}
const wordsFromBlock=(bytes,offset,len)=>{
  const w=new Array(16).fill(0);
  for(let i=0;i<len;i++) w[i>>2]|=bytes[offset+i]<<((i&3)*8);
  return w;
};
function chunkOutput(bytes, offset, len, counter){
  let cv=[...IV], blocks=Math.ceil(len/64)||1;
  for(let b=0;b<blocks;b++){
    const blockLen=Math.min(64,len-b*64);
    const flags=(b===0?CHUNK_START:0)|(b===blocks-1?CHUNK_END:0);
    const words=wordsFromBlock(bytes,offset+b*64,Math.max(0,blockLen));
    if(b===blocks-1) return {cv,words,counter,blockLen:Math.max(0,blockLen),flags};
    cv=compress(cv,words,counter,blockLen,flags).slice(0,8);
  }
}
const outputCv=(o)=>compress(o.cv,o.words,o.counter,o.blockLen,o.flags).slice(0,8);
function parentOutput(leftCv,rightCv){
  return {cv:[...IV],words:[...leftCv,...rightCv],counter:0,blockLen:64,flags:PARENT};
}
export function blake3Hex(input){
  const bytes=input instanceof Uint8Array?input:new TextEncoder().encode(String(input));
  const chunks=Math.max(1,Math.ceil(bytes.length/1024));
  let stack=[]; // {cv,totalChunks}
  let root=null;
  for(let c=0;c<chunks;c++){
    const len=Math.min(1024,bytes.length-c*1024);
    let out=chunkOutput(bytes,c*1024,Math.max(0,len),c);
    let total=c+1;
    // Merge while total is even, except keep last chunk output for root.
    while(total%2===0 && c!==chunks-1){
      const left=stack.pop();
      out=parentOutput(left.cv,outputCv(out));
      total/=2;
      if(total%2===1 || stack.length===0){ stack.push({cv:outputCv(out),totalChunks:c+1}); out=null; break; }
    }
    if(c===chunks-1) root=out;
    else if(out) stack.push({cv:outputCv(out),totalChunks:c+1});
  }
  while(stack.length){
    const left=stack.pop();
    root=parentOutput(left.cv,outputCv(root));
  }
  const words=compress(root.cv,root.words,root.counter,root.blockLen,root.flags|ROOT);
  return words.slice(0,8).map(w=>(w>>>0).toString(16).padStart(8,'0').match(/../g).reverse().join('')).join('');
}

const CONTENT_TYPES={html:'text/html; charset=utf-8',css:'text/css; charset=utf-8',js:'text/javascript; charset=utf-8',mjs:'text/javascript; charset=utf-8',json:'application/json',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',ico:'image/x-icon',txt:'text/plain; charset=utf-8',xml:'application/xml',wasm:'application/wasm',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf',map:'application/json',pdf:'application/pdf',mp4:'video/mp4',webm:'video/webm',mp3:'audio/mpeg'};
export const pagesContentType=(path)=>CONTENT_TYPES[String(path).split('.').pop().toLowerCase()]||'application/octet-stream';
export function pagesAssetHash(bytes,path){
  const ext=String(path).includes('.')?String(path).split('.').pop():'';
  const b64=Buffer.from(bytes).toString('base64');
  return blake3Hex(b64+ext).slice(0,32);
}
export const PAGES_SPECIAL_FILES=['_headers','_redirects','_routes.json'];
export function buildPagesManifest(files){
  const manifest={}, assets=new Map(), special={};
  for(const file of files){
    const rel=String(file.path).replace(/^\.?\//,'');
    if(!rel||rel.includes('..')) continue;
    const bytes=file.bytes instanceof Uint8Array?file.bytes:Buffer.from(file.content??file.bytes??'');
    if(PAGES_SPECIAL_FILES.includes(rel)){ special[rel]=bytes; continue; }
    const hash=pagesAssetHash(bytes,rel);
    manifest['/'+rel]=hash;
    if(!assets.has(hash)) assets.set(hash,{key:hash,value:Buffer.from(bytes).toString('base64'),metadata:{contentType:pagesContentType(rel)},base64:true});
  }
  if(!Object.keys(manifest).length) throw new Error('No deployable files found (manifest would be empty). Build first, check directory.');
  return {manifest,assets,special};
}

async function cf(fetchImpl,url,{method='GET',token,body,form,signal}={}){
  const res=await fetchImpl(url,{method,signal:signal||AbortSignal.timeout(60000),
    headers:{authorization:`Bearer ${token}`,'user-agent':'AgentForge/1.0',accept:'application/json',...(body!==undefined?{'content-type':'application/json'}:{})},
    body:form||(body!==undefined?JSON.stringify(body):undefined)});
  const text=await res.text(); let data; try{data=text?JSON.parse(text):null;}catch{data=text;}
  if(!res.ok||data?.success===false) throw new Error(`Cloudflare ${method} ${new URL(url).pathname} failed (${res.status}): ${JSON.stringify(data).slice(0,600)}`);
  return data;
}
export async function deployPagesDirect({accountId,project,branch='main',token,files,fetchImpl=fetch,signal,commitMessage='AgentForge deploy'}){
  if(!accountId||!project||!token) throw new Error('Cloudflare account, project and token are required.');
  const {manifest,assets,special}=buildPagesManifest(files);
  const base='https://api.cloudflare.com/client/v4';
  const tok=await cf(fetchImpl,`${base}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/upload-token`,{token,signal});
  const jwt=tok.result?.jwt; if(!jwt) throw new Error('Cloudflare upload-token returned no JWT.');
  const hashes=[...assets.keys()];
  let missing=hashes;
  try{
    const check=await cf(fetchImpl,`${base}/pages/assets/check-missing`,{method:'POST',token:jwt,body:{hashes},signal});
    if(Array.isArray(check.result)) missing=check.result;
  }catch{ /* upload all */ }
  const toUpload=missing.map(h=>assets.get(h)).filter(Boolean);
  for(let i=0;i<toUpload.length;i+=50){
    await cf(fetchImpl,`${base}/pages/assets/upload`,{method:'POST',token:jwt,body:toUpload.slice(i,i+50),signal});
  }
  await cf(fetchImpl,`${base}/pages/assets/upsert-hashes`,{method:'POST',token:jwt,body:{hashes},signal}).catch(()=>null);
  const form=new FormData();
  form.append('manifest',JSON.stringify(manifest)); // plain text field, not a Blob/file
  form.append('branch',branch);
  form.append('commit_dirty','true');
  form.append('commit_message',commitMessage);
  for(const [name,bytes] of Object.entries(special))
    form.append(name,new Blob([bytes],{type:'text/plain'}),name);
  const dep=await cf(fetchImpl,`${base}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/deployments`,{method:'POST',token,form,signal});
  const r=dep.result||{};
  return {deployment_id:r.id||null,url:r.url||r.aliases?.[0]||`https://${project}.pages.dev`,aliases:r.aliases||[],environment:r.environment||null,file_count:Object.keys(manifest).length,uploaded:toUpload.length};
}
