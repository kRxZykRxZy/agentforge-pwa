import {
  runSandboxCommand,
  readWorkspaceFile,
  writeWorkspaceFile,
  listWorkspaceFiles,
  searchWorkspaceFiles,
  shellQuote
} from './daytona.js';

// Kept for tests/back-compat; search now runs over fetch (DuckDuckGo HTML)
// so it works on Cloudflare Workers where there is no Python/subprocess.
export const SEARCH_WEB_SCRIPT = 'search_web.py';

const HTTP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AgentForge/1.0';

function assertPublicHttpUrl(target) {
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported.');
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const privateIpv4 = /^(?:0|10|127)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || privateIpv4) {
    throw new Error('Private or local URLs are not supported.');
  }
}

export async function httpGet(rawUrl, signal, fetchImpl = fetch) {
  let target = new URL(String(rawUrl || ''));
  assertPublicHttpUrl(target);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      let response;
      for (let redirects = 0; redirects <= 5; redirects++) {
        const timeout = AbortSignal.timeout(15000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        response = await fetchImpl(target, {
          redirect: 'manual',
          signal: combined,
          headers: {
            'User-Agent': HTTP_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.8',
            'Accept-Language': 'en-GB,en;q=0.9'
          }
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get('location');
        if (!location || redirects === 5) break;
        target = new URL(location, target);
        assertPublicHttpUrl(target);
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        await response.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 500 * attempt));
        continue;
      }
      const body = (await response.text()).slice(0, 40000);
      return {
        status: response.status,
        ok: response.ok,
        content_type: response.headers.get('content-type') || '',
        url: response.url || target.href,
        body,
        truncated: body.length >= 40000,
        attempts: attempt
      };
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }
  const cause = lastError?.cause;
  const detail = [lastError?.message, cause?.code, cause?.message].filter(Boolean).join(': ');
  throw new Error(`HTTP request failed for ${target.href} after 3 attempts: ${detail || 'fetch failed'}`, { cause: lastError });
}

const decodeEntities = (text) => String(text || '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

export function parseDuckDuckGoHtml(html, maxResults = 5) {
  const results = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = [...String(html).matchAll(snippetRe)].map((m) => decodeEntities(m[1]));
  let match;
  while ((match = linkRe.exec(String(html))) && results.length < maxResults) {
    let url = match[1].replace(/&amp;/g, '&');
    try {
      const parsed = new URL(url, 'https://duckduckgo.com');
      url = parsed.searchParams.get('uddg') || parsed.href;
    } catch { /* keep raw */ }
    results.push({
      title: decodeEntities(match[2]),
      url,
      snippet: snippets[results.length] || '',
      date: null
    });
  }
  return results;
}

export async function searchWeb(query, maxResults, signal, runner = null, fetchImpl = fetch) {
  // Test/back-compat path: an injected runner returns DDGS JSON on stdout.
  if (runner) {
    const { stdout } = await runner('python3', [SEARCH_WEB_SCRIPT, query, String(maxResults)], {
      timeout: 30000, maxBuffer: 1024 * 1024, signal
    });
    const results = JSON.parse(stdout || '[]');
    return {
      query,
      results: results.map(item => ({
        title: item.title || '',
        url: /^https?:\/\//.test(item.href || item.url || '') ? (item.href || item.url) : (item.href || item.url ? `https://search.yahoo.com${item.href || item.url}` : ''),
        snippet: item.body || item.snippet || '',
        date: item.date || null
      }))
    };
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const timeout = AbortSignal.timeout(20000);
      const response = await fetchImpl('https://html.duckduckgo.com/html/', {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          'User-Agent': HTTP_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
          'Accept-Language': 'en-GB,en;q=0.9'
        },
        body: new URLSearchParams({ q: query, kl: 'uk-en' }).toString()
      });
      if (!response.ok) throw new Error(`Search failed (HTTP ${response.status})`);
      const results = parseDuckDuckGoHtml(await response.text(), maxResults);
      if (results.length) return { query, results };
      throw new Error('Search returned no results.');
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError || new Error('Search failed.');
}
import { integrationAction, cleanToken, cloudflareBearerToken } from './integrations.js';
import { deployPagesDirect } from './pages-deploy.js';
import { applyUnifiedDiff } from './edit-file.js';
import { addMemory, listMemory, readMemory, searchMemory } from './memory.js';
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// Dedicated credential-isolated ship tools. The agent never sees saved
// tokens: the server injects them into a one-command subshell (masked in
// all output, see daytona.js) and the stored git remote stays token-free.
export function parseRepoSlug(repo) {
  const m = String(repo || '').trim().match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (!m) throw new Error('repo must be owner/name.');
  return { owner: m[1], name: m[2] };
}
export function buildGithubPushCommand({ owner, name, branch = 'main', commitMessage = 'AgentForge update', force = false }) {
  const cleanUrl = `https://github.com/${owner}/${name}.git`;
  // Double quotes: $GITHUB_TOKEN must expand in the secret subshell.
  // shellQuote() single-quotes would send the literal string as password.
  const pushUrl = `"https://x-access-token:\${GITHUB_TOKEN}@github.com/${owner}/${name}.git"`;
  return [
    'set -e',
    'git init -q -b ' + shellQuote(branch) + ' 2>/dev/null || git init -q',
    'git config user.email "agentforge@localhost"; git config user.name "AgentForge"',
    'git add -A',
    `git diff --cached --quiet || git commit -q -m ${shellQuote(commitMessage)}`,
    `git remote remove origin 2>/dev/null || true; git remote add origin ${shellQuote(cleanUrl)}`,
    `GIT_TERMINAL_PROMPT=0 git -c credential.helper= push ${force ? '--force ' : ''}${pushUrl} HEAD:${shellQuote(branch)}`,
    'git rev-parse --short HEAD; git status --short --branch'
  ].join(' && ');
}
export function buildCloudflareDeployCommand({ project, directory = 'dist', branch = 'main' }) {
  if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(String(project || ''))) throw new Error('project must be a Cloudflare Pages project name (lowercase, hyphens).');
  const dir = String(directory || 'dist').replace(/^\/workspace\/?/, '') || '.';
  if (dir.includes('..')) throw new Error('directory must stay inside the workspace.');
  return `npx -y wrangler@4 pages deploy ${shellQuote(dir)} --project-name ${shellQuote(project)} --branch ${shellQuote(branch)} --commit-dirty=true`;
}
const needSecret = (name) => {
  const v = cleanToken(process.env[name]);
  if (!v) throw new Error(`${name} is not configured. Add it in Tools > Secrets.`);
  return v;
};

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
      name: 'edit_file',
      description: 'Edit an existing UTF-8 text file in the shared Daytona /workspace by applying a unified diff. Prefer this over write_file for changes to existing files: send only the diff, not the whole file. Context and removed lines are verified exactly; if the diff does not apply, re-read the file and regenerate it. Example diff: "@@ -3,3 +3,3 @@\\n const a = 1;\\n-const b = 2;\\n+const b = 3;\\n const c = 4;".',
      parameters: obj({
        path: { type: 'string', description: 'Workspace-relative path of the existing file.' },
        diff: { type: 'string', description: 'Unified diff with @@ -oldStart,oldCount +newStart,newCount @@ hunks. Hunk header counts are ignored/inferred, so approximate headers are fine. Lines start with space (context), - (remove) or + (add). ---/+++ file headers are optional.' }
      }, ['path', 'diff'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_add',
      description: 'Save an item to persistent AgentForge memory (a list shared across all conversations and surviving restarts). Use for durable user preferences, project facts, decisions and reusable skills/workflows. Never store secrets, API keys or passwords.',
      parameters: obj({
        content: { type: 'string', description: 'The fact, preference, decision or workflow to remember.' },
        title: { type: 'string', description: 'Short title; derived from content if omitted.' },
        kind: { type: 'string', enum: ['memory', 'skill'], description: 'memory for facts/preferences, skill for reusable workflows. Defaults to memory.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for later search.' }
      }, ['content'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_read',
      description: 'Read persistent memory. With no id/title, returns the memory list (most recently updated first). With an id or exact title, returns that one item.',
      parameters: obj({
        id: { type: 'string', description: 'Optional memory item id or exact title.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'List size when no id is given; defaults to 50.' }
      })
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description: 'Search persistent memory/skills by keywords (title, tags and body). Use at the start of a task to recall relevant preferences, project facts and skills.',
      parameters: obj({
        query: { type: 'string', description: 'Keywords to search for.' },
        kind: { type: 'string', enum: ['memory', 'skill'], description: 'Optional kind filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum results; defaults to 20.' }
      }, ['query'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_list',
      description: 'List persistent memory/skill items, most recently updated first.',
      parameters: obj({
        kind: { type: 'string', enum: ['memory', 'skill'], description: 'Optional kind filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum items; defaults to 50.' }
      })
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
      description: 'Fetch a public HTTP(S) URL and return its status, content type and a truncated text body. Use this for API and website checks.',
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
  {type:'function',function:{name:'cloudflare_pages_api',description:'Cloudflare Pages API: test/list_accounts/list_projects/create_project/get_project/list_deployments/deploy/logs/list_env/set_env. account_id auto-resolved from token if unset. Params: account_id,project,deployment_id,branch,production_branch,name,value,environment.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'render_api',description:'Render API: test/list_services/get_service/list_deploys/deploy/logs/list_env/set_env/delete_env. Params: service_id,name,value.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'github_api',description:'GitHub API: test/create_repo/list_repos/get_repo/list_prs/create_pr/list_ci/rerun_ci/logs. create_repo params: name,description,private,auto_init. Other params: repo owner/name,title,head,base,body,run_id.',parameters:obj({action:{type:'string'},params:{type:'object'}},['action'])}},
  {type:'function',function:{name:'github_push',description:'Commit the sandbox workspace (or cwd) and push to GitHub using the saved GITHUB_TOKEN server-side. The token is injected only for this command, masked in output, and never stored in the git remote. Creates the repo first if create_repo is true. Use this instead of shell git push (shell has no credentials).',parameters:obj({repo:{type:'string',description:'owner/name'},cwd:{type:'string'},branch:{type:'string'},commit_message:{type:'string'},create_repo:{type:'boolean'},private:{type:'boolean'},force:{type:'boolean'}},['repo'])}},
  {type:'function',function:{name:'cloudflare_deploy',description:'Deploy a built directory to Cloudflare Pages via server-side Direct Upload (no wrangler/sandbox network needed) using saved Cloudflare OAuth/API token. Creates the Pages project if missing. Returns deployment URL.',parameters:obj({project:{type:'string'},directory:{type:'string',description:'Built output dir relative to cwd, default dist'},cwd:{type:'string'},branch:{type:'string'}},['project'])}}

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
    ['FREEINFERENCE_API_KEY','FreeInference'],['FREEINFERENCE_API_KEY_2','FreeInference account 2'],['DAYTONA_API_KEY','Daytona'],['APP_PASSWORD','Workspace password'],
    ['SESSION_SECRET','Session secret'],['SUPABASE_STATE_ENDPOINT','Supabase state'],['AGENTFORGE_INTERNAL_KEY','Internal key'],
    ['GITHUB_TOKEN','GitHub token'],['SUPABASE_ACCESS_TOKEN','Supabase'],['CLOUDFLARE_API_TOKEN','Cloudflare'],['CLOUDFLARE_ACCOUNT_ID','Cloudflare account'],['RENDER_API_KEY','Render']
  ].map(([name,label]) => ({ name, label, configured: Boolean(env[name]) }));
}

export async function executeTool(name, args, signal, onOutput, environment) {
  if (!environment && !['search_web','http_get','supabase_api','cloudflare_pages_api','render_api','github_api','memory_add','memory_read','memory_search','memory_list'].includes(name)) {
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
    case 'edit_file': {
      const current = await readWorkspaceFile(environment, args.path);
      const edited = applyUnifiedDiff(current.content, args.diff);
      if (edited.content === current.content) throw new Error('Diff produced no change to the file.');
      const written = await writeWorkspaceFile(environment, current.path, edited.content);
      return {
        ok: true, path: current.path, hunks: edited.hunks,
        additions: edited.additions, deletions: edited.deletions, bytes: written.bytes,
        diff: String(args.diff).slice(0, 12000)
      };
    }
    case 'memory_add':
      return addMemory(
        { kind: args.kind, title: args.title, content: args.content ?? args.body, tags: args.tags },
        { source: 'agent', conversationId: environment?.conversationId || null }
      );
    case 'memory_read':
      return readMemory(args.id || args.title || null, { limit: args.limit || 50 });
    case 'memory_search':
      return searchMemory(args.query, { kind: args.kind || null, limit: args.limit || 20 });
    case 'memory_list':
      return listMemory({ kind: args.kind || null, limit: args.limit || 50 });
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
      return searchWeb(query, maxResults, signal);
    }
    case 'http_get':
      return httpGet(args.url, signal);
    case 'supabase_api': return integrationAction('supabase',args.action,args.params||{},signal);
    case 'cloudflare_pages_api': return integrationAction('cloudflare',args.action,args.params||{},signal);
    case 'render_api': return integrationAction('render',args.action,args.params||{},signal);
    case 'github_api': return integrationAction('github',args.action,args.params||{},signal);
    case 'github_push': {
      const { owner, name } = parseRepoSlug(args.repo);
      const token = needSecret('GITHUB_TOKEN');
      let repoInfo = null;
      if (args.create_repo) repoInfo = await integrationAction('github', 'create_repo', { name, private: Boolean(args.private) }, signal);
      const branch = /^[A-Za-z0-9._/-]+$/.test(String(args.branch || 'main')) ? String(args.branch || 'main') : 'main';
      const result = await runSandboxCommand(environment,
        buildGithubPushCommand({ owner, name, branch, commitMessage: String(args.commit_message || 'AgentForge update').slice(0, 200), force: Boolean(args.force) }),
        { cwd: args.cwd, timeoutMs: 300000, signal, onOutput, secrets: { GITHUB_TOKEN: token } });
      return { repo: `${owner}/${name}`, url: repoInfo?.html_url || `https://github.com/${owner}/${name}`, branch, ...result };
    }
    case 'cloudflare_deploy': {
      const token = await cloudflareBearerToken();
      const test = await integrationAction('cloudflare', 'test', {}, signal);
      const accountId = cleanToken(process.env.CLOUDFLARE_ACCOUNT_ID) || test?.account_id;
      if (!accountId) throw new Error('Cloudflare account could not be resolved from the saved token.');
      try { await integrationAction('cloudflare', 'create_project', { project: args.project, branch: args.branch || 'main' }, signal); }
      catch (e) { if (!/already exists|8000002|409/i.test(e.message)) throw e; }
      // Server-side Direct Upload: pull built files out of the sandbox and
      // upload from AgentForge, so sandbox->Cloudflare/wrangler/npm
      // reachability cannot block the deploy.
      const dirRel = String(args.directory || 'dist').replace(/^\/workspace\/?/, '');
      if (dirRel.includes('..')) throw new Error('directory must stay inside the workspace.');
      const cwdRel = String(args.cwd || '').replace(/^\/workspace\/?/, '');
      const baseDir = '/workspace' + (cwdRel ? '/' + cwdRel.replace(/^\/+|\/+$/g,'') : '') + (dirRel && dirRel!=='.' ? '/' + dirRel.replace(/^\/+|\/+$/g,'') : '');
      const listing = await runSandboxCommand(environment,
        `cd ${shellQuote(baseDir)} && find . -type f -printf '%P\t%s\n' | head -2000`,
        { timeoutMs: 60000, signal, onOutput });
      if (listing.exit_code !== 0) throw new Error(`Deploy directory not found in sandbox: ${baseDir}. Build first. ${listing.stderr||''}`.slice(0,500));
      const entries = listing.stdout.split(/\r?\n/).filter(Boolean).map(line=>{const [path,size]=line.split('\t');return{path,size:Number(size)||0};});
      if (!entries.length) throw new Error(`Deploy directory is empty: ${baseDir}. Build first.`);
      const total = entries.reduce((a,e)=>a+e.size,0);
      if (total > 100*1024*1024) throw new Error('Deploy directory exceeds 100 MB direct-upload limit.');
      const files = [];
      for (const e of entries) {
        if (e.size > 25*1024*1024) throw new Error(`File exceeds Cloudflare Pages 25 MB limit: ${e.path}`);
        const bytes = await environment.sandbox.fs.downloadFile(`${baseDir}/${e.path}`);
        files.push({ path: e.path, bytes: Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes) });
      }
      const deployed = await deployPagesDirect({ accountId, project: args.project, branch: args.branch || 'main', token, files, signal });
      return { project: args.project, ...deployed, stdout: `Deployed ${deployed.file_count} files (${deployed.uploaded} uploaded) to ${deployed.url}`, stderr: '', exit_code: 0 };
    }
    case 'spawn_subagent':
      throw new Error('Subagents must be started by the parent agent orchestrator.');
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
