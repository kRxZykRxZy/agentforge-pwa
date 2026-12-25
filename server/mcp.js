export function normalizeMcpServer(input={}) {
  const name=String(input.name||'').trim().slice(0,80);
  const url=String(input.url||'').trim();
  if(!name) throw new Error('MCP server name is required.');
  let parsed; try{parsed=new URL(url)}catch{throw new Error('MCP server URL must be a valid http(s) URL.')}
  if(!['http:','https:'].includes(parsed.protocol)) throw new Error('MCP server URL must use http or https.');
  let headers=input.headers||{};
  if(typeof headers==='string'){ try{headers=JSON.parse(headers||'{}')}catch{throw new Error('MCP headers must be valid JSON.')} }
  if(!headers||typeof headers!=='object'||Array.isArray(headers)) throw new Error('MCP headers must be a JSON object.');
  headers=Object.fromEntries(Object.entries(headers).slice(0,20).map(([k,v])=>[String(k).slice(0,80),String(v).slice(0,2000)]));
  return {name,url:parsed.href,headers,enabled:input.enabled===false?0:1};
}
export function publicMcpServer(row){
  let headers={}; try{headers=JSON.parse(row.headers_json||'{}')}catch{}
  let tools=[]; try{tools=JSON.parse(row.last_tools_json||'[]')}catch{}
  return {...row,enabled:Boolean(row.enabled),headers:undefined,headerNames:Object.keys(headers),tools,last_tools_json:undefined,headers_json:undefined};
}
export async function testMcpServer(server,fetchImpl=fetch){
  const headers={'content-type':'application/json',accept:'application/json, text/event-stream',...(server.headers||{})};
  const call=async(method,params={})=>{
    const response=await fetchImpl(server.url,{method:'POST',headers,signal:AbortSignal.timeout(15000),body:JSON.stringify({jsonrpc:'2.0',id:Date.now(),method,params})});
    const text=await response.text();
    if(!response.ok) throw new Error(`MCP ${method} failed (${response.status}): ${text.slice(0,240)}`);
    const line=text.split(/\r?\n/).find(x=>x.startsWith('data:'))?.slice(5).trim()||text;
    const body=JSON.parse(line);
    if(body.error) throw new Error(body.error.message||`MCP ${method} error`);
    return body.result;
  };
  const init=await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'AgentForge',version:'1.0.0'}});
  const listed=await call('tools/list',{});
  return {ok:true,serverInfo:init?.serverInfo||null,protocolVersion:init?.protocolVersion||null,tools:(listed?.tools||[]).map(t=>({name:t.name,description:t.description||''}))};
}
