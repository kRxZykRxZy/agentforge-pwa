import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const runnerUrl = (process.env.RUNNER_URL || 'http://127.0.0.1:3020').replace(/\/$/, '');
const runnerToken = process.env.RUNNER_TOKEN || 'development-runner-token';

async function runnerRequest(route, options = {}) {
  const response = await fetch(`${runnerUrl}${route}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-runner-token': runnerToken,
      ...(options.headers || {})
    },
    signal: options.signal
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Runner returned HTTP ${response.status}`);
  return data;
}

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

async function runnerExec(command, cwd = '.', timeout_ms = 120000, signal, onOutput) {
  const response = await fetch(`${runnerUrl}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-runner-token': runnerToken },
    body: JSON.stringify({ command, cwd, timeout_ms }),
    signal
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Runner returned HTTP ${response.status}`);
  }
  if (!response.body) throw new Error('Runner did not return a command stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let result = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const item = JSON.parse(line);
      if (item.type === 'output') onOutput?.(item);
      if (item.type === 'result') result = item.result;
    }
  }
  pending += decoder.decode();
  if (pending.trim()) {
    const item = JSON.parse(pending);
    if (item.type === 'output') onOutput?.(item);
    if (item.type === 'result') result = item.result;
  }
  if (!result) throw new Error('Runner stream ended without an exit result.');
  return result;
}

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'shell_exec',
      description: 'Execute a Bash command with full shell access inside the isolated AgentForge runner container. Git, Node.js, npm, Python and common Unix tools are installed. The shared project directory is /workspace. Commands can create, edit, build, test and run projects. This is a real shell, not a command allowlist.',
      parameters: obj({
        command: { type: 'string', description: 'Bash command to run.' },
        cwd: { type: 'string', description: 'Working directory relative to /workspace. Defaults to .' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Timeout in milliseconds; maximum 600000.' }
      }, ['command'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from /workspace. File size limit is 1 MB.',
      parameters: obj({ path: { type: 'string', description: 'Workspace-relative path.' } }, ['path'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a UTF-8 text file in /workspace, creating parent directories as needed. File size limit is 1 MB.',
      parameters: obj({ path: { type: 'string', description: 'Workspace-relative path.' }, content: { type: 'string', description: 'Complete file content.' } }, ['path', 'content'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List a workspace directory recursively. node_modules, dist, and large git internals are skipped.',
      parameters: obj({ path: { type: 'string', description: 'Directory path relative to /workspace; defaults to .' }, depth: { type: 'integer', minimum: 1, maximum: 6 } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search text file contents under /workspace and return matching line numbers.',
      parameters: obj({ query: { type: 'string', description: 'Case-insensitive text to find.' } }, ['query'])
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Return git status for a repository in the workspace.',
      parameters: obj({ cwd: { type: 'string', description: 'Repository path relative to /workspace; defaults to .' } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Return the current git diff for a repository in the workspace.',
      parameters: obj({ cwd: { type: 'string', description: 'Repository path relative to /workspace; defaults to .' }, staged: { type: 'boolean', description: 'Show staged changes only.' } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_log',
      description: 'Show recent git commit history.',
      parameters: obj({ cwd: { type: 'string', description: 'Repository path relative to /workspace; defaults to .' }, limit: { type: 'integer', minimum: 1, maximum: 30 } })
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the public web for current information. Returns a concise list of result titles, URLs, snippets and dates. Use this when the task needs external research or up-to-date facts.',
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
      description: 'Fetch a public or internal HTTP(S) URL and return its status, content type and a truncated text body. Use this for API and website checks.',
      parameters: obj({ url: { type: 'string', description: 'Absolute HTTP or HTTPS URL.' } }, ['url'])
    }
  }
];

export async function executeTool(name, args, signal, onOutput) {
  switch (name) {
    case 'shell_exec':
      return runnerExec(args.command, args.cwd || '.', args.timeout_ms || 120000, signal, onOutput);
    case 'read_file':
      return runnerRequest(`/file?path=${encodeURIComponent(args.path)}`, { signal });
    case 'write_file':
      return runnerRequest('/file', { method: 'PUT', body: JSON.stringify({ path: args.path, content: args.content }), signal });
    case 'list_files':
      return runnerRequest(`/tree?path=${encodeURIComponent(args.path || '.')}&depth=${encodeURIComponent(args.depth || 4)}`, { signal });
    case 'search_files':
      return runnerRequest(`/search?q=${encodeURIComponent(args.query)}`, { signal });
    case 'git_status':
      return runnerExec('git status --short --branch', args.cwd || '.', 30000, signal, onOutput);
    case 'git_diff':
      return runnerExec(args.staged ? 'git diff --cached' : 'git diff', args.cwd || '.', 30000, signal, onOutput);
    case 'git_log': {
      const limit = Math.max(1, Math.min(30, Number(args.limit || 10)));
      return runnerExec(`git log -${limit} --oneline --decorate`, args.cwd || '.', 30000, signal, onOutput);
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
      ].join('\n');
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
    case 'http_get':
      return runnerRequest(`/http?url=${encodeURIComponent(args.url)}`, { signal });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
