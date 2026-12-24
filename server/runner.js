import 'dotenv/config';
import express from 'express';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const app = express();
const port = Number(process.env.RUNNER_PORT || 3020);
const token = process.env.RUNNER_TOKEN || 'development-runner-token';
const workspace = path.resolve(process.env.AGENT_WORKSPACE || '/workspace');
const maxTimeout = Math.max(1000, Number(process.env.MAX_SHELL_TIMEOUT_MS || 600000));
app.use(express.json({ limit: '2mb' }));

function authorized(req, res, next) {
  if (req.get('x-runner-token') !== token) return res.status(401).json({ error: 'Unauthorized runner request.' });
  next();
}

function safePath(input = '.') {
  const resolved = path.resolve(workspace, String(input));
  if (resolved !== workspace && !resolved.startsWith(`${workspace}${path.sep}`)) {
    throw new Error('Path must stay inside /workspace.');
  }
  return resolved;
}

function sendError(res, error) {
  const message = error instanceof Error ? error.message : 'Runner error';
  res.status(400).json({ error: message });
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'agentforge-runner' }));

app.post('/exec', authorized, async (req, res) => {
  const command = typeof req.body?.command === 'string' ? req.body.command : '';
  if (!command.trim()) return res.status(400).json({ error: 'A shell command is required.' });
  if (command.length > 30000) return res.status(413).json({ error: 'Command is too long (30,000 characters maximum).' });
  let cwd;
  try {
    cwd = safePath(req.body?.cwd || '.');
    const stat = await fs.stat(cwd);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'cwd must be a directory.' });
  } catch (error) { return sendError(res, error); }

  const requestedTimeout = Number(req.body?.timeout_ms || 120000);
  const timeoutMs = Math.min(maxTimeout, Math.max(1000, requestedTimeout));
  const started = Date.now();
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const sendLine = (payload) => { if (!res.destroyed) res.write(`${JSON.stringify(payload)}\n`); };
  const child = spawn('bash', ['-lc', command], {
    cwd,
    env: {
      PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/root',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      PWD: cwd,
      AGENT_WORKSPACE: workspace
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let finished = false;
  const maxOutput = 120000;
  let streamedBytes = 0;
  const emitOutput = (stream, chunk) => {
    const text = chunk.toString();
    streamedBytes += Buffer.byteLength(text);
    const remaining = Math.max(0, maxOutput - (streamedBytes - Buffer.byteLength(text)));
    if (remaining > 0) sendLine({ type: 'output', stream, text: text.slice(0, remaining) });
  };
  const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { child.kill(signal); } };
  child.stdout.on('data', (chunk) => { const text = chunk.toString(); stdout = (stdout + text).slice(-maxOutput); emitOutput('stdout', text); });
  child.stderr.on('data', (chunk) => { const text = chunk.toString(); stderr = (stderr + text).slice(-maxOutput); emitOutput('stderr', text); });
  const timer = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 2500).unref(); }, timeoutMs);
  child.on('error', (error) => {
    clearTimeout(timer);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  });
  child.on('close', (code, signal) => {
    finished = true;
    clearTimeout(timer);
    const result = {
      exit_code: code,
      signal,
      stdout,
      stderr,
      duration_ms: Date.now() - started,
      timed_out: timedOut,
      output_truncated: stdout.length >= maxOutput || stderr.length >= maxOutput
    };
    sendLine({ type: 'result', result });
    if (!res.destroyed) res.end();
  });
  res.on('close', () => {
    if (!finished) {
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 2500).unref();
    }
  });
});

app.get('/tree', authorized, async (req, res) => {
  try {
    const root = safePath(req.query.path || '.');
    const depthLimit = Math.max(1, Math.min(6, Number(req.query.depth || 4)));
    const ignored = new Set(['node_modules', '.git', '.cache', 'dist']);
    async function walk(folder, depth) {
      if (depth > depthLimit) return [];
      const entries = await fs.readdir(folder, { withFileTypes: true });
      const result = [];
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (ignored.has(entry.name) || entry.name === 'node_modules') continue;
        const absolute = path.join(folder, entry.name);
        const relative = path.relative(workspace, absolute).split(path.sep).join('/');
        if (entry.isDirectory()) result.push({ name: entry.name, path: relative, type: 'directory', children: await walk(absolute, depth + 1) });
        else {
          const stat = await fs.stat(absolute);
          result.push({ name: entry.name, path: relative, type: 'file', size: stat.size });
        }
      }
      return result;
    }
    res.json({ root: path.relative(workspace, root) || '.', entries: await walk(root, 1) });
  } catch (error) { sendError(res, error); }
});

app.get('/file', authorized, async (req, res) => {
  try {
    const file = safePath(req.query.path || '');
    const stat = await fs.stat(file);
    if (!stat.isFile()) return res.status(400).json({ error: 'Path is not a file.' });
    if (stat.size > 1024 * 1024) return res.status(413).json({ error: 'File is larger than 1 MB. Use shell commands to inspect it.' });
    const content = await fs.readFile(file, 'utf8');
    res.json({ path: path.relative(workspace, file).split(path.sep).join('/'), content, size: stat.size });
  } catch (error) { sendError(res, error); }
});

app.put('/file', authorized, async (req, res) => {
  try {
    const file = safePath(req.body?.path || '');
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (content.length > 1024 * 1024) return res.status(413).json({ error: 'File content exceeds 1 MB.' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
    res.json({ ok: true, path: path.relative(workspace, file).split(path.sep).join('/'), bytes: Buffer.byteLength(content) });
  } catch (error) { sendError(res, error); }
});

app.get('/search', authorized, async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (!query) return res.status(400).json({ error: 'Search query is required.' });
    const pattern = query.toLowerCase();
    const found = [];
    const ignored = new Set(['node_modules', '.git', 'dist', '.cache']);
    let visited = 0;
    async function walk(folder) {
      if (found.length >= 100 || visited >= 2000) return;
      let entries = [];
      try { entries = await fs.readdir(folder, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (found.length >= 100 || visited >= 2000) break;
        if (ignored.has(entry.name)) continue;
        const absolute = path.join(folder, entry.name);
        if (entry.isDirectory()) await walk(absolute);
        else {
          visited += 1;
          try {
            const stat = await fs.stat(absolute);
            if (stat.size > 300000 || stat.size === 0) continue;
            const content = await fs.readFile(absolute, 'utf8');
            if (content.includes('\0')) continue;
            const lines = content.split(/\r?\n/);
            lines.forEach((line, index) => {
              if (line.toLowerCase().includes(pattern) && found.length < 100) {
                found.push({ path: path.relative(workspace, absolute).split(path.sep).join('/'), line: index + 1, text: line.slice(0, 400) });
              }
            });
          } catch { /* skip binary, unreadable and transient files */ }
        }
      }
    }
    await walk(workspace);
    res.json({ results: found, files_scanned: visited, truncated: found.length >= 100 || visited >= 2000 });
  } catch (error) { sendError(res, error); }
});

app.get('/http', authorized, async (req, res) => {
  try {
    const target = new URL(String(req.query.url || ''));
    if (!['http:', 'https:'].includes(target.protocol)) return res.status(400).json({ error: 'Only HTTP and HTTPS URLs are supported.' });
    const response = await fetch(target, { signal: AbortSignal.timeout(20000), redirect: 'follow', headers: { 'user-agent': 'AgentForge/1.0' } });
    const body = (await response.text()).slice(0, 40000);
    res.json({ status: response.status, ok: response.ok, content_type: response.headers.get('content-type'), body, truncated: body.length >= 40000 });
  } catch (error) { sendError(res, error); }
});

await fs.mkdir(workspace, { recursive: true });

app.listen(port, process.env.RUNNER_BIND || '0.0.0.0', () => {
  console.log(`AgentForge shell runner listening on ${port}; workspace=${workspace}`);
});
