import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  db, createConversation, appendMessage, getMessages, createRun, getRun,
  listConversations, markConversationRead, listRuns, emitEvent, listEvents, onRunEvent, onRunMessage, getActiveRunForConversation,
  getActivePersistentRuns
} from './db.js';
import { startBackgroundRun, controlRun, restartPersistentRuns, fetchProviderModels, defaults, freeInferenceQueueStats } from './agent.js';
import { compactionThresholdTokens } from './context.js';
import { aggregateUsage } from './features.js';
import { getConversationEnvironment, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, pauseConversationSandboxIfIdle, listManagedEnvironments, deleteManagedEnvironment, checkDaytonaAuth, getSandboxResources, startIdleAutoPause, runSandboxCommand } from './daytona.js';
import { toolCatalog, secretStatus } from './tools.js';
import { normalizeMcpServer, publicMcpServer, testMcpServer } from './mcp.js';
import { integrationSecretStatus, saveEncryptedSecret, deleteEncryptedSecret, loadEncryptedSecrets, integrationAction, saveCloudflareOAuthTokens } from './integrations.js';
import { authRequired, githubOAuthConfigured, cloudflareOAuthConfigured, legacyPasswordLoginEnabled, allowedGithubLogin, appBaseUrl, createOAuthState, verifyOAuthState, githubAuthorizeUrl, cloudflareAuthorizeUrl, exchangeGithubCode, isAllowedGithubUser, exchangeCloudflareCode, sessionSubjectAllowed } from './oauth.js';
import { normaliseReasoningLevel, REASONING_LEVELS } from './reasoning.js';
import { addMemory, listMemory, readMemory, searchMemory, updateMemory, deleteMemory } from './memory.js';
loadEncryptedSecrets();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const app = express();
const port = Number(process.env.PORT || 3000);
const appPassword = process.env.APP_PASSWORD || '';
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(48).toString('hex');
const configuredMaxHours = Number(process.env.PERSISTENT_MAX_HOURS ?? 24);
const maxHours = Number.isFinite(configuredMaxHours) ? Math.max(1, Math.min(24, Math.floor(configuredMaxHours))) : 24;

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

function issueSession(res, req, sub = 'agentforge-workspace') {
  const token = jwt.sign({ sub }, sessionSecret, { expiresIn: '7d' });
  res.cookie('agentforge_session', token, {
    httpOnly: true,
    secure: req.secure || req.get('x-forwarded-proto') === 'https',
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function requireAuth(req, res, next) {
  if (!authRequired()) return next();
  const token = req.cookies?.agentforge_session;
  if (!token) return res.status(401).json({ error: 'Authentication required.', auth_required: true });
  try {
    const payload = jwt.verify(token, sessionSecret);
    if (!sessionSubjectAllowed(payload.sub)) throw new Error('not allowed');
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired. Sign in again.', auth_required: true });
  }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'agentforge',
    daytona: process.env.DAYTONA_API_KEY ? 'configured' : 'missing',
    database: db.open ? 'online' : 'offline'
  });
});

app.get('/api/status', async (req, res) => {
  let authenticated = !authRequired();
  if (authRequired() && req.cookies?.agentforge_session) {
    try { authenticated = sessionSubjectAllowed(jwt.verify(req.cookies.agentforge_session, sessionSecret).sub); } catch { authenticated = false; }
  }
  res.json({
    requiresAuth: authRequired(),
    auth: { githubOAuth: githubOAuthConfigured(), cloudflareOAuth: cloudflareOAuthConfigured(),
      cloudflareConnected: Boolean(process.env.CLOUDFLARE_OAUTH_ACCESS_TOKEN),
      allowedGithubLogin: allowedGithubLogin(), legacyPasswordLogin: legacyPasswordLoginEnabled() },
    reasoningLevels: REASONING_LEVELS,
    authenticated,
    apiKeyReady: Boolean(process.env.FREEINFERENCE_API_KEY && !/replace|your[-_ ]?key/i.test(process.env.FREEINFERENCE_API_KEY)),
    daytonaReady: (await checkDaytonaAuth()).authenticated,
    daytonaAuth: await checkDaytonaAuth(),
    freeInferenceQueue: freeInferenceQueueStats(),
    providerBaseUrl: process.env.FREEINFERENCE_BASE_URL || 'https://freeinference.org/v1',
    defaults,
    maxPersistentHours: maxHours,
    workspace: '/workspace'
  });
});

const baseUrlOf = (req) => appBaseUrl(process.env, `${req.protocol}://${req.get('host')}${req.originalUrl}`);
const stateCookieOpts = (req) => ({ httpOnly: true, secure: req.secure || req.get('x-forwarded-proto') === 'https', sameSite: 'lax', path: '/api/auth', maxAge: 600000 });
app.get('/api/auth/github', (req, res) => {
  if (!githubOAuthConfigured()) return res.status(503).json({ error: 'GitHub OAuth is not configured. Set GITHUB_OAUTH_CLIENT_ID/SECRET.' });
  const state = createOAuthState(sessionSecret, 'github-login');
  res.cookie('agentforge_oauth_state', state, stateCookieOpts(req));
  res.redirect(githubAuthorizeUrl(process.env, baseUrlOf(req), state));
});
app.get('/api/auth/github/callback', async (req, res) => {
  const state = String(req.query.state || '');
  if (!verifyOAuthState(sessionSecret, state, 'github-login') || state !== req.cookies?.agentforge_oauth_state) {
    return res.status(400).json({ error: 'Invalid OAuth state. Try signing in again.' });
  }
  try {
    const user = await exchangeGithubCode(process.env, baseUrlOf(req), String(req.query.code || ''));
    if (!isAllowedGithubUser(user.login)) return res.status(403).json({ error: `GitHub account ${user.login} is not allowed. Only ${allowedGithubLogin()} can sign in.` });
    issueSession(res, req, `github:${user.login}`);
    res.clearCookie('agentforge_oauth_state', { path: '/api/auth' });
    res.redirect('/');
  } catch (error) { res.status(502).json({ error: error.message || 'GitHub sign-in failed.' }); }
});
app.post('/api/auth/login', loginLimiter, (req, res) => {
  if (!legacyPasswordLoginEnabled() || githubOAuthConfigured()) {
    return res.status(410).json({ error: 'Password login is disabled. Sign in with GitHub.' });
  }
  if (!appPassword) return res.json({ ok: true, authRequired: false });
  if (!safeEqual(req.body?.password || '', appPassword)) return res.status(401).json({ error: 'Incorrect password.' });
  issueSession(res, req);
  res.json({ ok: true, authRequired: true });
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie('agentforge_session', { path: '/', sameSite: 'strict' });
  res.json({ ok: true });
});

app.use('/api', (req, res, next) => {
  if (['/health', '/status', '/auth/login', '/auth/logout', '/auth/github', '/auth/github/callback'].includes(req.path)) return next();
  return requireAuth(req, res, next);
});

app.get('/api/auth/cloudflare', (req, res) => {
  if (!cloudflareOAuthConfigured()) return res.status(503).json({ error: 'Cloudflare OAuth is not configured. Set CLOUDFLARE_OAUTH_CLIENT_ID/SECRET, or use an API token in Tools > Secrets.' });
  const state = createOAuthState(sessionSecret, 'cloudflare-connect');
  res.cookie('agentforge_cf_state', state, stateCookieOpts(req));
  res.redirect(cloudflareAuthorizeUrl(process.env, baseUrlOf(req), state));
});
app.get('/api/auth/cloudflare/callback', async (req, res) => {
  const state = String(req.query.state || '');
  if (!verifyOAuthState(sessionSecret, state, 'cloudflare-connect') || state !== req.cookies?.agentforge_cf_state) {
    return res.status(400).json({ error: 'Invalid OAuth state. Try connecting again.' });
  }
  try {
    saveCloudflareOAuthTokens(await exchangeCloudflareCode(process.env, baseUrlOf(req), String(req.query.code || '')));
    res.clearCookie('agentforge_cf_state', { path: '/api/auth' });
    res.redirect('/?cloudflare=connected');
  } catch (error) { res.status(502).json({ error: error.message || 'Cloudflare connect failed.' }); }
});
app.get('/api/models', async (_req, res) => {
  try {
    const models = await fetchProviderModels();
    res.json({ models, source: 'FreeInference /v1/models' });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Could not retrieve model catalogue.' });
  }
});

app.get('/api/conversations', (_req, res) => res.json({ conversations: listConversations(50) }));

app.get('/api/conversations/:id/context', (req, res) => {
  const conversation = db.prepare('SELECT id, mode FROM conversations WHERE id = ?').get(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
  const compaction = db.prepare('SELECT summary, through_seq FROM context_compactions WHERE conversation_id = ?').get(req.params.id);
  const afterSeq = compaction?.through_seq || 0;
  const row = db.prepare(`SELECT COUNT(*) AS messages,
      COALESCE(SUM(LENGTH(content) + COALESCE(LENGTH(metadata_json), 0)), 0) AS chars
    FROM messages WHERE conversation_id = ? AND rowid > ?`).get(req.params.id, afterSeq);
  const summaryTokens = compaction ? Math.ceil(compaction.summary.length / 4) : 0;
  // ~4 chars/token, matching server/context.js estimateTokens.
  const estimatedTokens = summaryTokens + Math.ceil((row.chars || 0) / 4) + (row.messages || 0) * 4;
  const thresholdTokens = compactionThresholdTokens();
  const usageRow = db.prepare(`SELECT e.data_json FROM events e
    JOIN runs r ON r.id = e.run_id
    WHERE r.conversation_id = ? AND e.type = 'model_usage'
    ORDER BY e.id DESC LIMIT 1`).get(req.params.id);
  let lastUsage = null;
  try { lastUsage = usageRow ? JSON.parse(usageRow.data_json) : null; } catch { lastUsage = null; }
  const usageEvents = db.prepare(`SELECT e.data_json FROM events e
    JOIN runs r ON r.id = e.run_id
    WHERE r.conversation_id = ? AND e.type = 'model_usage'
    ORDER BY e.id DESC LIMIT 5000`).all(req.params.id)
    .map((item) => { try { return JSON.parse(item.data_json); } catch { return {}; } });
  res.json({
    usage: aggregateUsage(usageEvents),
    conversationId: conversation.id,
    estimatedTokens,
    thresholdTokens,
    percent: Math.min(100, Math.round((estimatedTokens / thresholdTokens) * 1000) / 10),
    compacted: Boolean(compaction),
    messages: row.messages || 0,
    lastPromptTokens: lastUsage?.prompt_tokens ?? null,
    cachedShare: lastUsage?.cached_share ?? null
  });
});

app.get('/api/conversations/:id/resources', async (req, res) => {
  const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(req.params.id);
  if (!exists) return res.status(404).json({ error: 'Conversation not found.' });
  try { res.json(await getSandboxResources(String(req.params.id))); }
  catch (error) { res.status(502).json({ error: error instanceof Error ? error.message : 'Could not read sandbox resources.' }); }
});

async function deleteConversation(id) {
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  if (!conversation) return false;
  const active = db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND status IN ('running', 'queued') LIMIT 1").get(id);
  if (active) throw new Error('Stop the active run before deleting this chat.');
  if (conversation.daytona_sandbox_id) {
    await deleteManagedEnvironment(conversation.daytona_sandbox_id).catch((error) => {
      console.warn('Could not delete sandbox for deleted chat:', error?.message || error);
    });
  }
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  return true;
}

app.delete('/api/conversations/:id', async (req, res) => {
  try {
    if (!(await deleteConversation(String(req.params.id)))) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    res.json({ deleted: true, conversationId: String(req.params.id) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not delete chat.' });
  }
});

app.delete('/api/conversations', async (_req, res) => {
  const rows = db.prepare('SELECT id FROM conversations').all();
  let deleted = 0; const skipped = [];
  for (const row of rows) {
    try { if (await deleteConversation(row.id)) deleted += 1; }
    catch { skipped.push(row.id); }
  }
  res.json({ deleted, skipped: skipped.length });
});
app.post('/api/conversations', (req, res) => {
  const mode = ['chat', 'agent', 'persistent'].includes(req.body?.mode) ? req.body.mode : 'agent';
  // Reuse an existing empty chat instead of piling up duplicate empty
  // workspaces every time New chat is tapped.
  const empty = db.prepare(`SELECT c.* FROM conversations c WHERE c.mode = ?
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.id)
    ORDER BY c.updated_at DESC LIMIT 1`).get(mode);
  if (empty) return res.json({ conversation: empty, reused: true });
  const conversation = createConversation(mode);
  res.status(201).json({ conversation });
});
app.get('/api/environments', async (_req, res) => {
  try { res.json(await listManagedEnvironments()); }
  catch (error) { res.status(502).json({ error: error instanceof Error ? error.message : 'Could not list Daytona environments.' }); }
});
app.delete('/api/environments/:id', async (req, res) => {
  try { res.json(await deleteManagedEnvironment(String(req.params.id))); }
  catch (error) {
    res.status(error?.statusCode || 400).json({
      error: error instanceof Error ? error.message : 'Could not delete Daytona sandbox.',
      code: error?.code || null
    });
  }
});
app.get('/api/runs', (_req, res) => res.json({ runs: listRuns(50) }));

app.post('/api/conversations/:id/read', (req, res) => {
  const read = markConversationRead(req.params.id);
  if (!read) return res.status(404).json({ error: 'Conversation not found.' });
  res.json({ read });
});

app.get('/api/conversations/:id/messages', (req, res) => {
  const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(req.params.id);
  if (!exists) return res.status(404).json({ error: 'Conversation not found.' });
  res.json({ messages: getMessages(req.params.id, 120).map(({ id, role, content, metadata, created_at }) => ({ id, role, content, metadata, created_at })) });
});

app.get('/api/runs/:id', (req, res) => {
  const run = getRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  res.json({ run });
});

app.get('/api/runs/:id/events/history', (req, res) => {
  const run = getRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  const rows = db.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY id DESC LIMIT 400').all(run.id).reverse();
  const events = rows.map(({ id, type, data_json, created_at }) => ({ event_id: id, type, ...JSON.parse(data_json), created_at }));
  res.json({ events, lastEventId: rows.length ? rows[rows.length - 1].id : 0 });
});

app.get('/api/runs/:id/events', (req, res) => {
  const run = getRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const requestedAfter = Number(req.get('Last-Event-ID') || req.query.after || 0);
  let lastId = Number.isFinite(requestedAfter) ? Math.max(0, requestedAfter) : 0;
  let closed = false;
  const writeEvents = () => {
    if (closed) return;
    const events = db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT 200').all(run.id, lastId);
    for (const event of events) {
      lastId = event.id;
      res.write(`id: ${event.id}\ndata: ${JSON.stringify({ event_id: event.id, type: event.type, ...JSON.parse(event.data_json), created_at: event.created_at })}\n\n`);
    }
    if (!events.length) res.write(': keep-alive\n\n');
  };
  writeEvents();
  const timer = setInterval(writeEvents, 700);
  req.on('close', () => { closed = true; clearInterval(timer); });
});

app.post('/api/runs', (req, res) => {
  const mode = ['chat', 'agent', 'persistent'].includes(req.body?.mode) ? req.body.mode : 'agent';
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) return res.status(400).json({ error: 'Enter a prompt to start.' });
  if (mode !== 'chat' && !process.env.DAYTONA_API_KEY) return res.status(503).json({ error: 'DAYTONA_API_KEY is not configured on the backend.' });
  if (prompt.length > 30000) return res.status(413).json({ error: 'Prompt exceeds 30,000 characters.' });

  let conversation = null;
  if (req.body?.conversationId) {
    conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(String(req.body.conversationId));
    // A stale client-side conversation ID should not block starting a fresh conversation.
    if (!conversation) conversation = null;
  }
  if (!conversation) conversation = createConversation(mode, prompt.slice(0, 90));
  else {
    const active = db.prepare("SELECT id, mode, status FROM runs WHERE conversation_id = ? AND status IN ('running', 'queued', 'paused') ORDER BY created_at DESC LIMIT 1").get(conversation.id);
    if (active) return res.status(409).json({ error: 'This conversation already has an active run. Wait for it to finish or stop it before starting another.' });
    db.prepare('UPDATE conversations SET mode = ?, updated_at = ? WHERE id = ?').run(mode, new Date().toISOString(), conversation.id);
  }

  const rawDuration = req.body?.durationHours;
  const parsedDuration = rawDuration === undefined || rawDuration === null || rawDuration === '' ? 3 : Number(rawDuration);
  const requestedHours = Number.isFinite(parsedDuration) ? parsedDuration : 3;
  // Sub-hour runs allowed (15 min minimum), stored as fractional hours.
  const durationHours = mode === 'persistent' ? Math.round(Math.max(0.25, Math.min(maxHours, 24, requestedHours)) * 100) / 100 : null;
  const defaultModel = mode === 'chat' ? defaults.chat : mode === 'persistent' ? defaults.persistentExecutor : defaults.agent;
  const executorModel = String(req.body?.model || req.body?.executorModel || defaultModel).trim();
  const reviewerModel = String(req.body?.reviewerModel || defaults.persistentReviewer).trim();
  if (!executorModel || executorModel.length > 160 || !/^[a-zA-Z0-9._:/-]+$/.test(executorModel)) return res.status(400).json({ error: 'Invalid model ID.' });
  if (!reviewerModel || reviewerModel.length > 160 || !/^[a-zA-Z0-9._:/-]+$/.test(reviewerModel)) return res.status(400).json({ error: 'Invalid reviewer model ID.' });

  const reasoningLevel = normaliseReasoningLevel(req.body?.reasoningLevel);
  const run = createRun({
    conversationId: conversation.id,
    mode,
    prompt,
    executorModel,
    reviewerModel: mode === 'persistent' ? reviewerModel : null,
    durationHours,
    reasoningLevel,
    planMode: Boolean(req.body?.planMode) && mode !== 'chat'
  });
  appendMessage({ conversationId: conversation.id, runId: run.id, role: 'user', content: prompt });
  emitEvent(run.id, 'queued', { mode, model: executorModel, reviewer_model: mode === 'persistent' ? reviewerModel : null });
  startBackgroundRun(run.id);
  res.status(202).json({ runId: run.id, conversationId: conversation.id, run });
});

app.post('/api/conversations/:id/follow-up', (req, res) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) return res.status(400).json({ error: 'Follow-up prompt is required.' });
  if (prompt.length > 20000) return res.status(413).json({ error: 'Follow-up is too long.' });
  const active = getActiveRunForConversation(req.params.id);
  if (!active) return res.status(409).json({ error: 'No active persistent run is attached to this conversation. Start a new Agent or Persistent run instead.' });
  appendMessage({ conversationId: req.params.id, runId: active.id, role: 'user', content: prompt });
  emitEvent(active.id, 'follow_up', { prompt });
  res.json({ ok: true, runId: active.id, queued: true });
});

app.post('/api/runs/:id/action', async (req, res) => {
  try {
    const run = await controlRun(req.params.id, req.body?.action);
    res.json({ run });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not update run.' });
  }
});

async function withWorkspace(conversationId, callback) {
  if (!conversationId) throw new Error('Select an Agent or Persistent conversation to open its workspace.');
  const environment = await getConversationEnvironment(String(conversationId));
  try {
    return await callback(environment);
  } finally {
    await pauseConversationSandboxIfIdle(String(conversationId)).catch((error) => {
      console.warn('Could not pause idle Daytona workspace:', error?.message || error);
    });
  }
}

app.get('/api/workspace/tree', async (req, res) => {
  try {
    const data = await withWorkspace(req.query.conversationId, (environment) =>
      listWorkspaceFiles(environment, req.query.path || '.', req.query.depth || 4));
    res.json(data);
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Could not list Daytona workspace.' }); }
});

app.get('/api/workspace/file', async (req, res) => {
  try {
    const data = await withWorkspace(req.query.conversationId, (environment) =>
      readWorkspaceFile(environment, req.query.path || ''));
    res.json(data);
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Could not read Daytona file.' }); }
});

app.put('/api/workspace/file', async (req, res) => {
  try {
    const data = await withWorkspace(req.body?.conversationId, (environment) =>
      writeWorkspaceFile(environment, req.body?.path || '', req.body?.content || ''));
    res.json(data);
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Could not write Daytona file.' }); }
});

app.get('/api/mcp-servers', (_req,res)=>res.json({servers:db.prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC').all().map(publicMcpServer)}));
app.post('/api/mcp-servers', (req,res)=>{try{const data=normalizeMcpServer(req.body);const id=crypto.randomUUID();const now=new Date().toISOString();db.prepare('INSERT INTO mcp_servers (id,name,url,headers_json,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id,data.name,data.url,JSON.stringify(data.headers),data.enabled,now,now);res.status(201).json({server:publicMcpServer(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id))})}catch(e){res.status(400).json({error:e.message})}});
app.patch('/api/mcp-servers/:id', (req,res)=>{const row=db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(req.params.id);if(!row)return res.status(404).json({error:'MCP server not found.'});try{const data=normalizeMcpServer({name:req.body?.name??row.name,url:req.body?.url??row.url,headers:req.body?.headers??JSON.parse(row.headers_json||'{}'),enabled:req.body?.enabled??Boolean(row.enabled)});db.prepare('UPDATE mcp_servers SET name=?,url=?,headers_json=?,enabled=?,updated_at=? WHERE id=?').run(data.name,data.url,JSON.stringify(data.headers),data.enabled,new Date().toISOString(),row.id);res.json({server:publicMcpServer(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(row.id))})}catch(e){res.status(400).json({error:e.message})}});
app.delete('/api/mcp-servers/:id', (req,res)=>{const r=db.prepare('DELETE FROM mcp_servers WHERE id=?').run(req.params.id);res.status(r.changes?200:404).json(r.changes?{ok:true}:{error:'MCP server not found.'})});
app.post('/api/mcp-servers/:id/test', async(req,res)=>{const row=db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(req.params.id);if(!row)return res.status(404).json({error:'MCP server not found.'});try{const result=await testMcpServer({url:row.url,headers:JSON.parse(row.headers_json||'{}')});db.prepare('UPDATE mcp_servers SET last_status=?,last_tools_json=?,last_tested_at=?,updated_at=? WHERE id=?').run('connected',JSON.stringify(result.tools),new Date().toISOString(),new Date().toISOString(),row.id);res.json(result)}catch(e){db.prepare('UPDATE mcp_servers SET last_status=?,last_tested_at=?,updated_at=? WHERE id=?').run('error: '+e.message.slice(0,240),new Date().toISOString(),new Date().toISOString(),row.id);res.status(502).json({error:e.message})}});

app.get('/api/memory', (req, res) => {
  try {
    const query = String(req.query.q || req.query.query || '').trim();
    const options = { kind: req.query.kind || null, limit: req.query.limit || 100, offset: req.query.offset || 0 };
    res.json(query ? searchMemory(query, options) : listMemory(options));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/memory', (req, res) => {
  try { res.status(201).json(addMemory(req.body || {}, { source: 'ui' })); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/memory/:id', (req, res) => {
  try { res.json(readMemory(req.params.id)); }
  catch (e) { res.status(404).json({ error: e.message }); }
});
app.patch('/api/memory/:id', (req, res) => {
  try { res.json(updateMemory(req.params.id, req.body || {})); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/memory/:id', (req, res) => {
  try { res.json(deleteMemory(req.params.id)); }
  catch (e) { res.status(404).json({ error: e.message }); }
});

app.get('/api/tools', (_req, res) => res.json({ tools: toolCatalog(), secrets: integrationSecretStatus() }));
app.get('/api/integrations', (_req,res)=>res.json({secrets:integrationSecretStatus()}));
app.post('/api/integrations/secrets', (req,res)=>{try{res.json({secret:saveEncryptedSecret(req.body?.name,req.body?.value),secrets:integrationSecretStatus()})}catch(e){res.status(400).json({error:e.message})}});
app.delete('/api/integrations/secrets/:name', (req,res)=>res.json({...deleteEncryptedSecret(req.params.name),secrets:integrationSecretStatus()}));
app.post('/api/integrations/:provider/action', async(req,res)=>{try{res.json({result:await integrationAction(req.params.provider,req.body?.action,req.body?.params||{})})}catch(e){res.status(502).json({error:e.message})}});

app.post('/api/workspace/terminal', async (req, res) => {
  const command = String(req.body?.command || '').trim();
  if (!command) return res.status(400).json({ error: 'Command is required.' });
  if (command.length > 4000) return res.status(413).json({ error: 'Command is too long.' });
  try {
    const data = await withWorkspace(req.body?.conversationId, (environment) =>
      runSandboxCommand(environment, command, { cwd: req.body?.cwd || undefined, timeoutMs: Math.min(120000, Math.max(1000, Number(req.body?.timeoutMs) || 60000)) }));
    res.json(data);
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Terminal command failed.' }); }
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use(express.static(path.join(rootDir, 'dist'), { index: false, maxAge: '1h' }));
app.use((_req, res) => res.sendFile(path.join(rootDir, 'dist', 'index.html')));

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname !== '/ws') { socket.destroy(); return; }
  if (appPassword) {
    const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith('agentforge_session='));
    const token = cookie ? decodeURIComponent(cookie.slice('agentforge_session='.length)) : '';
    try { if (!token) throw new Error('missing'); jwt.verify(token, sessionSecret); }
    catch { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  }
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) { socket.destroy(); return; } }
    catch { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
wss.on('connection', (ws) => {
  const subscriptions = new Set();
  const unsubscribeEvent = onRunEvent((event) => {
    if (subscriptions.has(event.run_id) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'event', event }));
  });
  const unsubscribeMessage = onRunMessage((message) => {
    if (subscriptions.has(message.run_id) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'message', message }));
  });
  const unsubscribe = () => { unsubscribeEvent(); unsubscribeMessage(); };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', async (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { ws.send(JSON.stringify({ type: 'error', error: 'Invalid WebSocket message.' })); return; }
    if (message.type === 'ping') {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong', after: Math.max(0, Number(message.after) || 0) }));
      return;
    }
    if (message.type !== 'subscribe' || typeof message.runId !== 'string') return;
    const run = getRun(message.runId);
    if (!run) { ws.send(JSON.stringify({ type: 'error', error: 'Run not found.' })); return; }
    subscriptions.add(run.id);
    const after = Math.max(0, Number(message.after) || 0);
    const history = listEvents(run.id, after, 1000).map((row) => ({
      event_id: row.id, run_id: run.id, type: row.type, ...row.data, created_at: row.created_at
    }));
    for (const event of history) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'event', event }));
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'subscribed', runId: run.id, lastEventId: history.at(-1)?.event_id || after }));
  });
  ws.on('close', unsubscribe);
  ws.on('error', unsubscribe);
});
// Drop half-dead sockets so clients reconnect instead of hanging.
const wsHeartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, 30000);
wsHeartbeat.unref?.();
server.listen(port, '0.0.0.0', () => {
  console.log(`AgentForge listening on ${port} (HTTP + WebSocket)`);
  if (!authRequired()) console.warn('GitHub OAuth is not configured: authentication is disabled. Set GITHUB_OAUTH_CLIENT_ID/SECRET before exposing this service publicly.');
  if (!process.env.FREEINFERENCE_API_KEY) console.warn('FREEINFERENCE_API_KEY is not set. Add it to the backend environment.');
  restartPersistentRuns(getActivePersistentRuns);
  startIdleAutoPause();
});
