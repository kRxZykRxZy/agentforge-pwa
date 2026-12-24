import { Daytona } from '@daytona/sdk';
import path from 'node:path';
import { db, setConversationSandbox } from './db.js';

const IMAGE_NAME = 'agentforge-node22-bookworm';
const IMAGE_REF = 'node:22-bookworm-slim';
const WORKSPACE = '/workspace';
const SANDBOX_RESOURCES = {
  cpu: 2,
  cpuMax: 2,
  memoryMib: 4096,
  memoryMaxMib: 4096,
  diskMib: 20480,
  diskMaxMib: 20480
};
const contexts = new Map();
const locks = new Map();
let client;
let imagePromise;

function getClient() {
  const apiKey = process.env.DAYTONA_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('DAYTONA_API_KEY is not configured on the AgentForge backend.');
  }
  // Pass the Render secret explicitly so the SDK cannot select a different
  // credential source from its environment/configuration fallback.
  client ||= new Daytona({ apiKey });
  return client;
}

async function withConversationLock(conversationId, callback) {
  const previous = locks.get(conversationId) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const current = previous.catch(() => undefined).then(() => gate);
  locks.set(conversationId, current);
  await previous.catch(() => undefined);
  try {
    return await callback();
  } finally {
    release();
    if (locks.get(conversationId) === current) locks.delete(conversationId);
  }
}

async function ensureImage() {
  if (!imagePromise) {
    imagePromise = getClient().v2.images.pull(IMAGE_REF, {
      name: IMAGE_NAME,
      timeoutSeconds: 180
    }).then(() => IMAGE_NAME).catch((error) => {
      imagePromise = null;
      throw error;
    });
  }
  return imagePromise;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function safeWorkspacePath(input = '.') {
  const resolved = path.resolve(WORKSPACE, String(input || '.'));
  if (resolved !== WORKSPACE && !resolved.startsWith(`${WORKSPACE}${path.sep}`)) {
    throw new Error('Workspace paths must stay inside /workspace.');
  }
  return resolved;
}

async function ensureSandboxReady(sandbox) {
  if (sandbox.state === 'paused' || sandbox.state === 'stopped') {
    await sandbox.start(180);
  } else if (sandbox.state !== 'started') {
    await sandbox.wait({ until: 'started', timeoutSeconds: 120 });
  }
}

async function ensureToolsInstalled(sandbox) {
  const setup = await sandbox.exec(
    "mkdir -p /workspace && if ! command -v bash >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bash git python3 python3-pip python3-venv curl jq procps unzip zip build-essential; fi && git config --global user.name 'AgentForge' && git config --global user.email 'agentforge@users.noreply.github.com'",
    { timeoutSeconds: 600, executionTimeoutSeconds: 600 }
  );
  if (setup.exitCode !== undefined && setup.exitCode !== 0) {
    throw new Error(`Could not prepare the Daytona workspace: ${setup.stderr || setup.stdout || 'sandbox setup failed'}`);
  }
}

export async function getConversationEnvironment(conversationId) {
  if (!conversationId) throw new Error('A conversation ID is required to open a Daytona workspace.');
  let stage = 'load_conversation';
  try { return await withConversationLock(conversationId, async () => {
    const row = db.prepare('SELECT id, mode, daytona_sandbox_id, daytona_session_id FROM conversations WHERE id = ?').get(conversationId);
    if (!row) throw new Error('Conversation not found.');
    if (row.mode === 'chat') throw new Error('Chat mode does not have a Daytona workspace.');

    const cached = contexts.get(conversationId);
    stage = 'initialize_client';
    const daytona = getClient();
    let sandbox = cached?.sandbox || null;

    if (!sandbox && row.daytona_sandbox_id) {
      stage = 'retrieve_existing_sandbox';
      try {
        sandbox = await daytona.v2.get(row.daytona_sandbox_id);
      } catch (error) {
        if (error?.statusCode !== 404 && error?.code !== 'NOT_FOUND') throw error;
      }
    }

    if (!sandbox) {
      stage = 'pull_image';
      const image = await ensureImage();
      stage = 'create_sandbox';
      sandbox = await daytona.v2.create(image, {
        name: `agentforge-${conversationId}`,
        persistent: true,
        resources: SANDBOX_RESOURCES,
        lifecyclePolicy: { timeoutSeconds: 86400, onTimeout: 'stop' },
        waitSeconds: 120,
        createTimeoutSeconds: 600
      });
    }

    stage = 'start_sandbox';
    await ensureSandboxReady(sandbox);
    stage = 'install_workspace_tools';
    await ensureToolsInstalled(sandbox);

    stage = 'connect_shell_session';
    let session = cached?.session || null;
    if (!session && row.daytona_session_id) {
      try {
        session = sandbox.process.connectSession(row.daytona_session_id);
        await session.get();
      } catch {
        session = null;
      }
    }
    if (!session) {
      stage = 'create_shell_session';
      session = await sandbox.process.createSession({
        cwd: WORKSPACE,
        shell: '/bin/bash',
        login: true,
        tag: 'agentforge-shell'
      });
    }

    stage = 'save_sandbox_reference';
    setConversationSandbox(conversationId, sandbox.id, session.id);
    const environment = { sandbox, session };
    contexts.set(conversationId, environment);
    return environment;
  }); } catch (error) {
    const status = error?.statusCode ?? error?.status ?? error?.response?.status;
    // Log diagnostic metadata only. Never log the API key, request headers,
    // response body, or raw SDK error message.
    console.error('[Daytona] workspace operation failed', {
      stage,
      name: typeof error?.name === 'string' ? error.name : 'Error',
      status: Number.isInteger(status) ? status : undefined,
      code: typeof error?.code === 'string' ? error.code.slice(0, 80) : undefined,
      requestId: typeof error?.requestId === 'string' ? error.requestId.slice(0, 120) : undefined
    });
    if (status === 401 || error?.name === 'DaytonaAuthenticationError') {
      throw new Error('Daytona authentication failed (HTTP 401). The DAYTONA_API_KEY configured on Render was rejected. Check that it is valid, not expired, and issued for the Daytona project that owns these sandboxes.');
    }
    if (status === 403 || error?.name === 'DaytonaAuthorizationError') {
      throw new Error('Daytona denied sandbox access (HTTP 403). The API key needs permission to create and use sandboxes in its project.');
    }
    throw error;
  }
}

export async function runSandboxCommand(environment, command, {
  cwd,
  timeoutMs = 120000,
  signal,
  onOutput
} = {}) {
  const startedAt = Date.now();
  const workingDirectory = cwd ? safeWorkspacePath(cwd) : null;
  const source = workingDirectory ? `cd ${shellQuote(workingDirectory)} && ${command}` : String(command);
  const seconds = Math.max(1, Math.ceil(Number(timeoutMs) / 1000));
  const result = await environment.session.run(source, {
    timeoutSeconds: Math.max(30, seconds + 10),
    executionTimeoutSeconds: seconds,
    signal
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (stdout) onOutput?.({ stream: 'stdout', text: stdout });
  if (stderr) onOutput?.({ stream: 'stderr', text: stderr });
  return {
    exit_code: result.exitCode ?? (result.reason === 'completed' ? 0 : null),
    signal: result.signal || null,
    stdout,
    stderr,
    duration_ms: Date.now() - startedAt,
    timed_out: result.reason === 'timed_out',
    output_truncated: false
  };
}

export async function readWorkspaceFile(environment, inputPath) {
  const absolute = safeWorkspacePath(inputPath);
  const stat = await runSandboxCommand(environment, `test -f ${shellQuote(absolute)} && wc -c < ${shellQuote(absolute)}`, { timeoutMs: 30000 });
  if (stat.exit_code !== 0) throw new Error('File not found.');
  const size = Number(stat.stdout.trim());
  if (size > 1024 * 1024) throw new Error('File is larger than 1 MB. Use shell commands to inspect it.');
  const content = await environment.sandbox.fs.readText(absolute);
  return { path: path.relative(WORKSPACE, absolute).split(path.sep).join('/'), content, size };
}

export async function writeWorkspaceFile(environment, inputPath, content) {
  const absolute = safeWorkspacePath(inputPath);
  if (typeof content !== 'string') throw new Error('File content must be text.');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > 1024 * 1024) throw new Error('File content exceeds 1 MB.');
  await runSandboxCommand(environment, `mkdir -p ${shellQuote(path.dirname(absolute))}`, { timeoutMs: 30000 });
  await environment.sandbox.fs.writeText(absolute, content);
  return { ok: true, path: path.relative(WORKSPACE, absolute).split(path.sep).join('/'), bytes };
}

export async function listWorkspaceFiles(environment, inputPath = '.', depth = 4) {
  const absolute = safeWorkspacePath(inputPath);
  const maxDepth = Math.max(1, Math.min(6, Number(depth) || 4));
  const command = `find ${shellQuote(absolute)} -mindepth 1 -maxdepth ${maxDepth} \\( -type d \\( -name node_modules -o -name .git -o -name dist -o -name .cache \\) -prune \\) -o -printf '%y\\t%p\\t%s\\n' | sort | head -500`;
  const result = await runSandboxCommand(environment, command, { timeoutMs: 30000 });
  if (result.exit_code !== 0) throw new Error(result.stderr || 'Could not list workspace files.');
  const root = path.relative(WORKSPACE, absolute).split(path.sep).join('/') || '.';
  const nodes = [];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [kind, fullPath, size] = line.split('\t');
    if (!fullPath) continue;
    const relative = path.relative(WORKSPACE, fullPath).split(path.sep).join('/');
    const node = {
      name: path.basename(fullPath),
      path: relative,
      type: kind === 'd' ? 'directory' : 'file'
    };
    if (node.type === 'directory') node.children = [];
    else node.size = Number(size) || 0;
    nodes.push(node);
  }
  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const entries = [];
  for (const node of nodes) {
    const parent = path.posix.dirname(node.path);
    if (parent === root || (root === '.' && parent === '.')) entries.push(node);
    else byPath.get(parent)?.children.push(node);
  }
  const sortTree = (items) => {
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) if (item.children) sortTree(item.children);
  };
  sortTree(entries);
  return { root, entries };
}

export async function searchWorkspaceFiles(environment, query) {
  const value = String(query || '').trim();
  if (!value) throw new Error('Search query is required.');
  const command = `grep -RniF --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=.cache -- ${shellQuote(value)} ${WORKSPACE} 2>/dev/null | head -100`;
  const result = await runSandboxCommand(environment, command, { timeoutMs: 30000 });
  const matches = [];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = line.match(/^(.+?):(\d+):(.*)$/);
    if (!match) continue;
    matches.push({
      path: path.relative(WORKSPACE, match[1]).split(path.sep).join('/'),
      line: Number(match[2]),
      text: match[3].slice(0, 400)
    });
  }
  return { results: matches, files_scanned: null, truncated: matches.length >= 100 };
}

export async function pauseConversationSandbox(conversationId) {
  if (!conversationId) return { paused: false, reason: 'no_conversation' };
  return withConversationLock(conversationId, async () => {
    const row = db.prepare('SELECT daytona_sandbox_id FROM conversations WHERE id = ?').get(conversationId);
    if (!row?.daytona_sandbox_id) return { paused: false, reason: 'no_sandbox' };
    let sandbox = contexts.get(conversationId)?.sandbox || null;
    if (!sandbox) sandbox = await getClient().v2.get(row.daytona_sandbox_id);
    if (sandbox.state !== 'started' && sandbox.state !== 'paused') await sandbox.refreshData();
    if (sandbox.state === 'started') await sandbox.stop(120);
    return { paused: sandbox.state === 'stopped', state: sandbox.state };
  });
}

export async function pauseConversationSandboxIfIdle(conversationId) {
  if (!conversationId) return;
  const active = db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND status IN ('queued', 'running', 'paused') LIMIT 1").get(conversationId);
  if (!active) await pauseConversationSandbox(conversationId);
}

export async function terminateConversationCommands(conversationId) {
  const environment = contexts.get(conversationId);
  if (!environment) return;
  try {
    await environment.sandbox.process.killAll({ tag: 'agentforge-shell', timeoutSeconds: 10 });
  } catch (error) {
    console.warn('Could not terminate Daytona shell processes:', error?.message || error);
  }
  setConversationSandbox(conversationId, environment.sandbox.id, null);
  contexts.delete(conversationId);
}


export async function listManagedEnvironments() {
  const daytona = getClient();
  const linked = new Map(db.prepare('SELECT id, title, mode, daytona_sandbox_id, updated_at FROM conversations WHERE daytona_sandbox_id IS NOT NULL').all()
    .map((row) => [row.daytona_sandbox_id, row]));
  const environments = [];
  // @daytona/sdk v2 list() returns a paginated { items, nextCursor } result,
  // not an async iterable. Follow every page so the manager shows all sandboxes.
  let cursor;
  do {
    const page = await daytona.v2.list({ ...(cursor ? { cursor } : {}), limit: 100 });
    for (const sandbox of page.items || []) {
      const name = String(sandbox.name || '');
      if (!name.startsWith('agentforge-')) continue;
      const conversation = linked.get(sandbox.id) || null;
      environments.push({
        id: sandbox.id,
        name,
        state: sandbox.state || 'unknown',
        createdAt: sandbox.createdAt || sandbox.created_at || null,
        updatedAt: sandbox.updatedAt || sandbox.updated_at || null,
        conversationId: conversation?.id || null,
        conversationTitle: conversation?.title || null,
        mode: conversation?.mode || null,
        managed: Boolean(conversation)
      });
    }
    cursor = page.nextCursor || undefined;
  } while (cursor);
  return environments.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function deleteManagedEnvironment(sandboxId) {
  const sandbox = await getClient().v2.get(sandboxId);
  if (!String(sandbox.name || '').startsWith('agentforge-')) {
    throw new Error('Only AgentForge-managed Daytona sandboxes can be deleted here.');
  }
  const linked = db.prepare('SELECT id FROM conversations WHERE daytona_sandbox_id = ?').get(sandboxId);
  if (linked) {
    const active = db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND status IN ('queued', 'running', 'paused') LIMIT 1").get(linked.id);
    if (active) throw new Error('Stop the active run before deleting its environment.');
  }
  await sandbox.delete(120, true);
  if (linked) {
    contexts.delete(linked.id);
    setConversationSandbox(linked.id, null, null);
  }
  return { deleted: true, sandboxId };
}
