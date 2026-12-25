import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  runSandboxCommand,
  readWorkspaceFile,
  writeWorkspaceFile,
  listWorkspaceFiles,
  searchWorkspaceFiles
} from './daytona.js';

const execFileAsync = promisify(execFile);
import { integrationAction } from './integrations.js';
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'shell_exec',
      description: 'Execute a Bash command in this conversation\'s persistent Daytona Linux sandbox. The /workspace filesystem, running processes and shell session are shared across turns and with subagents. Node.js, npm, Git, Python 3 and common Unix tools are available.',
      parameters: obj({
        command: { type: 'string', description: 'Bash command to run.' },
        cwd: { type: 'string', description: 'Optional working directory relative to /workspace. If omitted, keep the current shell directory.' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Timeout in milliseconds; maximum 600000.' }
      }, ['command'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the shared Daytona /workspace. File size limit is 1 MB.',
      parameters: obj({ path: { type: 'string', description: 'Workspace-relative path.' } }, ['path'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a UTF-8 text file in the shared Daytona /workspace, creating parent directories as needed. File size limit is 1 MB.',
      parameters: obj({ path: { type: 'string', description: 'Workspace-relative path.' }, content: { type: 'string', description: 'Complete file content.' } }, ['path', 'content'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List a directory in the shared Daytona /workspace recursively. node_modules, dist, and large git internals are skipped.',
      parameters: obj({ path: { type: 'string', description: 'Directory path relative to /workspace; defaults to .' }, depth: { type: 'integer', minimum: 1, maximum: 6 } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search text file contents under the shared Daytona /workspace and return matching line numbers.',
      parameters: obj({ query: { type: 'string', description: 'Case-insensitive text to find.' } }, ['query'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Return git status for a repository in the shared Daytona workspace.',
      parameters: obj({ cwd: { type: 'string', description: 'Optional repository path relative to /workspace; otherwise use the current shell directory.' } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Return the current git diff for a repository in the shared Daytona workspace.',
      parameters: obj({ cwd: { type: 'string', description: 'Optional repository path relative to /workspace; otherwise use the current shell directory.' }, staged: { type: 'boolean', description: 'Show staged changes only.' } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_log',
      description: 'Show recent git commit history.',
      parameters: obj({ cwd: { type: 'string', description: 'Optional repository path relative to /workspace; otherwise use the current shell directory.' }, limit: { type: 'integer', minimum: 1, maximum: 30 } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the public web for current information. Returns result titles, URLs, snippets and dates.',
      parameters: obj({
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results to return; defaults to 5.' }
      }, ['query'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'http_get',
      description: 'Fetch an HTTP(S) URL from inside the Daytona sandbox and return its status, content type and a truncated text body. Use this for API and website checks.',
      parameters: obj({ url: { type: 'string', description: 'Absolute HTTP or HTTPS URL.' } }, ['url'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_todo',
      description: 'Update the visible todo/progress checklist for this run. Call it at the start with your planned steps, then again whenever a step starts or finishes. Keep exactly one step in_progress.',
      parameters: obj({
        todos: { type: 'array', items: { type: 'object', properties: {
          title: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done'] }
        }, required: ['title', 'status'] } }
      }, ['todos'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'spawn_subagent',
      description: 'Delegate a focused independent task to a subagent. It shares this conversation\'s Daytona sandbox, files, shell and Git workspace. Subagents cannot create further subagents. Use for parallelisable research, review or implementation subtasks; maximum 3 subagents per run.',
      parameters: obj({
        task: { type: 'string', description: 'A specific, self-contained task with the expected result.' },
        model: { type: 'string', description: 'Optional model ID. Defaults to the parent agent model.' }
      }, ['task'])
    }
  }
  ,{type:'function',function:{name:'supabase_api',description:'Supabase Management API: test/list_projects/get_project/list_functions/list_secrets/set_secret/delete_secret/logs. Params: project_ref,name,value.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'cloudflare_pages_api',description:'Cloudflare Pages API: test/list_accounts/list_projects/get_project/list_deployments/deploy/logs/list_env/set_env. Params: account_id,project,deployment_id,branch,name,value,environment.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'render_api',description:'Render API: test/list_services/get_service/list_deploys/deploy/logs/list_env/set_env/delete_env. Params: service_id,name,value.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'github_api',description:'GitHub API: test/list_repos/get_repo/list_prs/create_pr/list_ci/rerun_ci/logs. Params: repo owner/name,title,head,base,body,run_id.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}}

];

export function toolCatalog() {
  return TOOL_DEFINITIONS.map(tool => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: Object.keys(tool.function.parameters?.properties || {}),
    required: tool.function.parameters?.required || []
  }));
}

export function secretStatus(env = process.env) {
  return [
    ['FREEINFERENCE_API_KEY','FreeInference'],['DAYTONA_API_KEY','Daytona'],['APP_PASSWORD','Workspace password'],
    ['SESSION_SECRET','Session secret'],['SUPABASE_STATE_ENDPOINT','Supabase state'],['AGENTFORGE_INTERNAL_KEY','Internal key'],
    ['GITHUB_TOKEN','GitHub token'],['SUPABASE_ACCESS_TOKEN','Supabase'],['CLOUDFLARE_API_TOKEN','Cloudflare'],['CLOUDFLARE_ACCOUNT_ID','Cloudflare account'],['RENDER_API_KEY','Render']
  ].map(([name,label]) => ({ name, label, configured: Boolean(env[name]) }));
}

export async function executeTool(name, args, signal, onOutput, environment) {
  if (!environment && !['search_web','supabase_api','cloudflare_pages_api','render_api','github_api'].includes(name)) {
    throw new Error('This tool requires an active Daytona conversation workspace.');
  }
  switch (name) {
    case 'shell_exec':
      return runSandboxCommand(environment, args.command, {
        cwd: args.cwd,
        timeoutMs: args.timeout_ms || 120000,
        signal,
        onOutput
      });
    case 'read_file':
      return readWorkspaceFile(environment, args.path);
    case 'write_file':
      return writeWorkspaceFile(environment, args.path, args.content);
    case 'list_files':
      return listWorkspaceFiles(environment, args.path || '.', args.depth || 4);
    case 'search_files':
      return searchWorkspaceFiles(environment, args.query);
    case 'git_status':
      return runSandboxCommand(environment, 'git status --short --branch', { cwd: args.cwd, timeoutMs: 30000, signal, onOutput });
    case 'git_diff':
      return runSandboxCommand(environment, args.staged ? 'git diff --cached' : 'git diff', { cwd: args.cwd, timeoutMs: 30000, signal, onOutput });
    case 'git_log': {
      const limit = Math.max(1, Math.min(30, Number(args.limit || 10)));
      return runSandboxCommand(environment, `git log -${limit} --oneline --decorate`, { cwd: args.cwd, timeoutMs: 30000, signal, onOutput });
    }
    case 'search_web': {
      const query = String(args.query || '').trim();
      if (!query || query.length > 500) throw new Error('Search query must be between 1 and 500 characters.');
      const maxResults = Math.max(1, Math.min(10, Number(args.max_results || 5)));
      const pythonCode = [
        'import json, sys',
        'from ddgs import DDGS',
        'query = sys.argv[1]',
        'max_results = int(sys.argv[2])',
        'with DDGS() as ddgs:',
        '    results = list(ddgs.text(query, max_results=max_results))',
        'print(json.dumps(results))'
      ].join('\\n');
      const { stdout } = await execFileAsync('python3', ['-c', pythonCode, query, String(maxResults)], {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
        signal
      });
      const results = JSON.parse(stdout || '[]');
      return {
        query,
        results: results.map(item => ({
          title: item.title || '',
          url: item.href || item.url || '',
          snippet: item.body || item.snippet || '',
          date: item.date || null
        }))
      };
    }
    case 'http_get': {
      const target = new URL(String(args.url || ''));
      if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported.');
      const script = "const u=process.argv[1]; const c=new AbortController(); const t=setTimeout(()=>c.abort(),20000); fetch(u,{signal:c.signal,redirect:'follow'}).then(async r=>{const b=(await r.text()).slice(0,40000); console.log(JSON.stringify({status:r.status,ok:r.ok,content_type:r.headers.get('content-type')||'',url:r.url,body:b,truncated:b.length>=40000}));}).catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>clearTimeout(t));";
      const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
      const result = await runSandboxCommand(environment, `node -e ${quote(script)} ${quote(target.href)}`, {
        timeoutMs: 25000,
        signal
      });
      if (result.exit_code !== 0) throw new Error(result.stderr || 'HTTP request failed inside the Daytona sandbox.');
      return JSON.parse(result.stdout);
    }
    case 'supabase_api': return integrationAction('supabase',args.action,args.params||{},signal);
    case 'cloudflare_pages_api': return integrationAction('cloudflare',args.action,args.params||{},signal);
    case 'render_api': return integrationAction('render',args.action,args.params||{},signal);
    case 'github_api': return integrationAction('github',args.action,args.params||{},signal);
    case 'spawn_subagent':
      throw new Error('Subagents must be started by the parent agent orchestrator.');
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
