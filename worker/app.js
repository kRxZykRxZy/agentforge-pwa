// AgentForge HTTP API as a fetch handler (Cloudflare Workers / Durable
// Object). Mirrors server/index.js routes exactly so the existing PWA UI
// works unchanged; the Node/Express host remains for local/Render use.
import {
  db, ensureSchema, createConversation, appendMessage, getMessages, createRun, getRun,
  listConversations, markConversationRead, listRuns, emitEvent, onRunEvent, onRunMessage,
  getActiveRunForConversation, getActivePersistentRuns, getResumableRuns
} from '../server/db.js';
import { startBackgroundRun, activeRunPromise, controlRun, restartPersistentRuns, fetchProviderModels, defaults, freeInferenceQueueStats, freeInferenceAccountStatus } from '../server/agent.js';
import { compactionThresholdTokens } from '../server/context.js';
import { aggregateUsage } from '../server/features.js';
import {
  getConversationEnvironment, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile,
  pauseConversationSandboxIfIdle, listManagedEnvironments, deleteManagedEnvironment,
  checkDaytonaAuth, getSandboxResources, runSandboxCommand, startIdleAutoPause
} from '../server/daytona.js';
import { toolCatalog } from '../server/tools.js';
import { normalizeMcpServer, publicMcpServer, testMcpServer } from '../server/mcp.js';
import { integrationSecretStatus, saveEncryptedSecret, deleteEncryptedSecret, loadEncryptedSecrets, integrationAction, saveCloudflareOAuthTokens } from '../server/integrations.js';
import { authRequired, githubOAuthConfigured, cloudflareOAuthConfigured, legacyPasswordLoginEnabled, allowedGithubLogin, appBaseUrl, createOAuthState, verifyOAuthState, githubAuthorizeUrl, cloudflareAuthorizeUrl, exchangeGithubCode, isAllowedGithubUser, exchangeCloudflareCode, sessionSubjectAllowed, stateCookie, clearStateCookie } from '../server/oauth.js';
import { normaliseReasoningLevel, REASONING_LEVELS } from '../server/reasoning.js';
import { addMemory, listMemory, readMemory, searchMemory, updateMemory, deleteMemory } from '../server/memory.js';
import { supabaseStateReady } from '../server/persistence.js';

loadEncryptedSecrets();

const maxHours = (() => {
  const configured = Number(process.env.PERSISTENT_MAX_HOURS ?? 24);
  return Number.isFinite(configured) ? Math.max(1, Math.min(24, Math.floor(configured))) : 24;
})();
const appPassword = () => process.env.APP_PASSWORD || '';
const sessionSecret = () => process.env.SESSION_SECRET || process.env.AGENTFORGE_INTERNAL_KEY || 'agentforge-dev-secret';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    ...headers
  }
});
const err = (message, status = 400, extra = {}) => json({ error: message, ...extra }, status);

// HS256 JWT via WebCrypto (same format jsonwebtoken issued on Node).
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (text) => Uint8Array.from(
  atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function hmacKey() {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(sessionSecret()),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function issueSession(sub = 'agentforge-workspace') {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(new TextEncoder().encode(JSON.stringify(
    { sub, iat: now, exp: now + 7 * 24 * 3600 })));
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(),
    new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}
async function verifySession(token) {
  if (!token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  try {
    const valid = await crypto.subtle.verify('HMAC', await hmacKey(),
      b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    return (!payload.exp || payload.exp > Math.floor(Date.now() / 1000)) && sessionSubjectAllowed(payload.sub);
  } catch { return false; }
}
function sessionCookie(request) {
  const cookie = request.headers.get('cookie') || '';
  const part = cookie.split(';').map((p) => p.trim()).find((p) => p.startsWith('agentforge_session='));
  return part ? decodeURIComponent(part.slice('agentforge_session='.length)) : '';
}
async function isAuthenticated(request) {
  if (!authRequired()) return true;
  return verifySession(sessionCookie(request));
}
function cookieValue(request, name) {
  const part = (request.headers.get('cookie') || '').split(';').map((p) => p.trim())
    .find((p) => p.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
const redirect = (location, cookies = []) => {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
};
function safeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

// Login rate limit (per-isolate; the DO is a single instance).
const loginAttempts = new Map();
function loginLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, reset: now + 15 * 60 * 1000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 15 * 60 * 1000; }
  entry.count += 1;
  loginAttempts.set(ip, entry);
  return entry.count > 10;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 2 * 1024 * 1024) throw new Error('Request body too large.');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error('Invalid JSON body.'); }
}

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

export { ensureSchema };

export function bootBackground() {
  // Every DO instance boot: schema + encrypted secrets may belong to a
  // newer instance/storage than the cached module state.
  ensureSchema();
  loadEncryptedSecrets();
  restartPersistentRuns(getActivePersistentRuns);
  startIdleAutoPause();
}

// Watchdog invoked from the DO alarm: resume agent/persistent runs
// whose segment yielded (subrequest budget) or whose background task
// was evicted with the isolate. Returns in-flight segment promises so
// the alarm invocation can waitUntil them — that invocation's fresh
// subrequest budget is what the resumed segment spends.
export function watchdog() {
  const promises = [];
  for (const run of getResumableRuns()) {
    if (run.mode === 'persistent' && run.expires_at && new Date(run.expires_at).getTime() <= Date.now()) continue;
    startBackgroundRun(run.id);
    const promise = activeRunPromise(run.id);
    if (promise) promises.push(promise);
  }
  return promises;
}

export async function handleRequest(request, ctx = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const seg = path.split('/').filter(Boolean); // ['api', ...]

  try {
    // Public endpoints
    if (path === '/api/health') {
      return json({
        ok: true, service: 'agentforge', host: 'cloudflare-workers',
        daytona: process.env.DAYTONA_API_KEY ? 'configured' : 'missing',
        database: 'online', supabaseState: supabaseStateReady() ? 'configured' : 'missing'
      });
    }
    if (path === '/api/status') {
      const daytonaAuth = await checkDaytonaAuth();
      return json({
        requiresAuth: authRequired(),
        auth: { githubOAuth: githubOAuthConfigured(), cloudflareOAuth: cloudflareOAuthConfigured(),
          cloudflareConnected: Boolean(process.env.CLOUDFLARE_OAUTH_ACCESS_TOKEN),
          allowedGithubLogin: allowedGithubLogin(), legacyPasswordLogin: legacyPasswordLoginEnabled() },
        reasoningLevels: REASONING_LEVELS,
        authenticated: await isAuthenticated(request),
        apiKeyReady: freeInferenceAccountStatus().configured > 0,
        accounts: freeInferenceAccountStatus(),
        daytonaReady: daytonaAuth.authenticated,
        daytonaAuth,
        freeInferenceQueue: freeInferenceQueueStats(),
        providerBaseUrl: process.env.FREEINFERENCE_BASE_URL || 'https://freeinference.org/v1',
        defaults,
        maxPersistentHours: maxHours,
        workspace: '/workspace',
        host: 'cloudflare-workers',
        supabaseState: supabaseStateReady()
      });
    }
    if (path === '/api/auth/github' && method === 'GET') {
      if (!githubOAuthConfigured()) return err('GitHub OAuth is not configured. Set GITHUB_OAUTH_CLIENT_ID/SECRET.', 503);
      const state = createOAuthState(sessionSecret(), 'github-login');
      return redirect(githubAuthorizeUrl(process.env, appBaseUrl(process.env, request.url), state),
        [stateCookie('agentforge_oauth_state', state, url.protocol === 'https:')]);
    }
    if (path === '/api/auth/github/callback' && method === 'GET') {
      const state = url.searchParams.get('state') || '';
      if (!verifyOAuthState(sessionSecret(), state, 'github-login')
        || state !== cookieValue(request, 'agentforge_oauth_state')) {
        return err('Invalid OAuth state. Try signing in again.', 400);
      }
      try {
        const user = await exchangeGithubCode(process.env, appBaseUrl(process.env, request.url),
          url.searchParams.get('code') || '');
        if (!isAllowedGithubUser(user.login)) {
          return err(`GitHub account ${user.login} is not allowed. Only ${allowedGithubLogin()} can sign in.`, 403);
        }
        const token = await issueSession(`github:${user.login}`);
        const secure = url.protocol === 'https:';
        return redirect('/', [
          `agentforge_session=${encodeURIComponent(token)}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`,
          clearStateCookie('agentforge_oauth_state')]);
      } catch (error) { return err(error.message || 'GitHub sign-in failed.', 502); }
    }
    if (path === '/api/auth/login' && method === 'POST') {
      // Password login replaced by GitHub OAuth; legacy only if explicitly enabled.
      if (!legacyPasswordLoginEnabled() || githubOAuthConfigured()) {
        return err('Password login is disabled. Sign in with GitHub.', 410);
      }
      if (loginLimited(request.headers.get('cf-connecting-ip') || 'unknown')) {
        return err('Too many login attempts. Try again later.', 429);
      }
      if (!appPassword()) return json({ ok: true, authRequired: false });
      const body = await readBody(request);
      if (!safeEqual(body?.password || '', appPassword())) return err('Incorrect password.', 401);
      const token = await issueSession();
      const secure = url.protocol === 'https:';
      return json({ ok: true, authRequired: true }, 200, {
        'set-cookie': `agentforge_session=${encodeURIComponent(token)}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Strict; Path=/; Max-Age=${7 * 24 * 3600}`
      });
    }
    if (path === '/api/auth/logout' && method === 'POST') {
      return json({ ok: true }, 200, {
        'set-cookie': 'agentforge_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
      });
    }

    if (!(await isAuthenticated(request))) {
      return err('Authentication required.', 401, { auth_required: true });
    }

    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(request).catch((e) => { throw e; }) : {};

    if (path === '/api/auth/cloudflare' && method === 'GET') {
      if (!cloudflareOAuthConfigured()) return err('Cloudflare OAuth is not configured. Set CLOUDFLARE_OAUTH_CLIENT_ID/SECRET, or use an API token in Tools > Secrets.', 503);
      const state = createOAuthState(sessionSecret(), 'cloudflare-connect');
      return redirect(cloudflareAuthorizeUrl(process.env, appBaseUrl(process.env, request.url), state),
        [stateCookie('agentforge_cf_state', state, url.protocol === 'https:')]);
    }
    if (path === '/api/auth/cloudflare/callback' && method === 'GET') {
      const state = url.searchParams.get('state') || '';
      if (!verifyOAuthState(sessionSecret(), state, 'cloudflare-connect')
        || state !== cookieValue(request, 'agentforge_cf_state')) {
        return err('Invalid OAuth state. Try connecting again.', 400);
      }
      try {
        const tokens = await exchangeCloudflareCode(process.env, appBaseUrl(process.env, request.url),
          url.searchParams.get('code') || '');
        saveCloudflareOAuthTokens(tokens);
        return redirect('/?cloudflare=connected', [clearStateCookie('agentforge_cf_state')]);
      } catch (error) { return err(error.message || 'Cloudflare connect failed.', 502); }
    }
    if (path === '/api/models') {
      try {
        return json({ models: await fetchProviderModels(), source: 'FreeInference /v1/models' });
      } catch (error) {
        return err(error instanceof Error ? error.message : 'Could not retrieve model catalogue.', 502);
      }
    }
    if (path === '/api/conversations' && method === 'GET') {
      return json({ conversations: listConversations(50) });
    }
    if (path === '/api/conversations' && method === 'POST') {
      const mode = ['chat', 'agent', 'persistent'].includes(body?.mode) ? body.mode : 'agent';
      const empty = db.prepare(`SELECT c.* FROM conversations c WHERE c.mode = ?
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.id)
        ORDER BY c.updated_at DESC LIMIT 1`).get(mode);
      if (empty) return json({ conversation: empty, reused: true });
      return json({ conversation: createConversation(mode) }, 201);
    }
    if (path === '/api/conversations' && method === 'DELETE') {
      const rows = db.prepare('SELECT id FROM conversations').all();
      let deleted = 0; const skipped = [];
      for (const row of rows) {
        try { if (await deleteConversation(row.id)) deleted += 1; }
        catch { skipped.push(row.id); }
      }
      return json({ deleted, skipped: skipped.length });
    }

    // /api/conversations/:id[/...]
    if (seg[0] === 'api' && seg[1] === 'conversations' && seg[2]) {
      const id = decodeURIComponent(seg[2]);
      const sub = seg[3];
      if (!sub && method === 'DELETE') {
        try {
          if (!(await deleteConversation(id))) return err('Conversation not found.', 404);
          return json({ deleted: true, conversationId: id });
        } catch (error) { return err(error.message, 400); }
      }
      if (sub === 'read' && method === 'POST') {
        const read = markConversationRead(id);
        if (!read) return err('Conversation not found.', 404);
        return json({ read });
      }
      if (sub === 'messages' && method === 'GET') {
        const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
        if (!exists) return err('Conversation not found.', 404);
        return json({ messages: getMessages(id, 120).map(({ id: mid, role, content, metadata, created_at }) => ({ id: mid, role, content, metadata, created_at })) });
      }
      if (sub === 'context' && method === 'GET') {
        const conversation = db.prepare('SELECT id, mode FROM conversations WHERE id = ?').get(id);
        if (!conversation) return err('Conversation not found.', 404);
        const compaction = db.prepare('SELECT summary, through_seq FROM context_compactions WHERE conversation_id = ?').get(id);
        const afterSeq = compaction?.through_seq || 0;
        const row = db.prepare(`SELECT COUNT(*) AS messages,
            COALESCE(SUM(LENGTH(content) + COALESCE(LENGTH(metadata_json), 0)), 0) AS chars
          FROM messages WHERE conversation_id = ? AND rowid > ?`).get(id, afterSeq);
        const summaryTokens = compaction ? Math.ceil(compaction.summary.length / 4) : 0;
        const estimatedTokens = summaryTokens + Math.ceil((row.chars || 0) / 4) + (row.messages || 0) * 4;
        const thresholdTokens = compactionThresholdTokens();
        const usageRow = db.prepare(`SELECT e.data_json FROM events e
          JOIN runs r ON r.id = e.run_id
          WHERE r.conversation_id = ? AND e.type = 'model_usage'
          ORDER BY e.id DESC LIMIT 1`).get(id);
        let lastUsage = null;
        try { lastUsage = usageRow ? JSON.parse(usageRow.data_json) : null; } catch { lastUsage = null; }
        const usageEvents = db.prepare(`SELECT e.data_json FROM events e
          JOIN runs r ON r.id = e.run_id
          WHERE r.conversation_id = ? AND e.type = 'model_usage'
          ORDER BY e.id DESC LIMIT 5000`).all(id)
          .map((item) => { try { return JSON.parse(item.data_json); } catch { return {}; } });
        return json({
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
      }
      if (sub === 'resources' && method === 'GET') {
        const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
        if (!exists) return err('Conversation not found.', 404);
        try { return json(await getSandboxResources(id)); }
        catch (error) { return err(error.message, 502); }
      }
      if (sub === 'follow-up' && method === 'POST') {
        const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) return err('Follow-up prompt is required.');
        if (prompt.length > 20000) return err('Follow-up is too long.', 413);
        const active = getActiveRunForConversation(id);
        if (!active) return err('No active persistent run is attached to this conversation. Start a new Agent or Persistent run instead.', 409);
        appendMessage({ conversationId: id, runId: active.id, role: 'user', content: prompt });
        emitEvent(active.id, 'follow_up', { prompt });
        return json({ ok: true, runId: active.id, queued: true });
      }
    }

    if (path === '/api/environments' && method === 'GET') {
      try { return json(await listManagedEnvironments()); }
      catch (error) { return err(error.message, 502); }
    }
    if (seg[0] === 'api' && seg[1] === 'environments' && seg[2] && method === 'DELETE') {
      try { return json(await deleteManagedEnvironment(decodeURIComponent(seg[2]))); }
      catch (error) { return err(error.message, error?.statusCode || 400, { code: error?.code || null }); }
    }

    if (path === '/api/runs' && method === 'GET') return json({ runs: listRuns(50) });
    if (path === '/api/runs' && method === 'POST') {
      const mode = ['chat', 'agent', 'persistent'].includes(body?.mode) ? body.mode : 'agent';
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) return err('Enter a prompt to start.');
      if (mode !== 'chat' && !process.env.DAYTONA_API_KEY) return err('DAYTONA_API_KEY is not configured on the backend.', 503);
      if (prompt.length > 30000) return err('Prompt exceeds 30,000 characters.', 413);
      let conversation = null;
      if (body?.conversationId) {
        conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(String(body.conversationId)) || null;
      }
      if (!conversation) conversation = createConversation(mode, prompt.slice(0, 90));
      else {
        const active = db.prepare("SELECT id, mode, status FROM runs WHERE conversation_id = ? AND status IN ('running', 'queued', 'paused') ORDER BY created_at DESC LIMIT 1").get(conversation.id);
        if (active) return err('This conversation already has an active run. Wait for it to finish or stop it before starting another.', 409);
        db.prepare('UPDATE conversations SET mode = ?, updated_at = ? WHERE id = ?').run(mode, new Date().toISOString(), conversation.id);
      }
      const rawDuration = body?.durationHours;
      const parsedDuration = rawDuration === undefined || rawDuration === null || rawDuration === '' ? 3 : Number(rawDuration);
      const requestedHours = Number.isFinite(parsedDuration) ? parsedDuration : 3;
      const durationHours = mode === 'persistent' ? Math.round(Math.max(0.25, Math.min(maxHours, 24, requestedHours)) * 100) / 100 : null;
      const defaultModel = mode === 'chat' ? defaults.chat : mode === 'persistent' ? defaults.persistentExecutor : defaults.agent;
      const executorModel = String(body?.model || body?.executorModel || defaultModel).trim();
      const reviewerModel = String(body?.reviewerModel || defaults.persistentReviewer).trim();
      if (!executorModel || executorModel.length > 160 || !/^[a-zA-Z0-9._:/-]+$/.test(executorModel)) return err('Invalid model ID.');
      if (!reviewerModel || reviewerModel.length > 160 || !/^[a-zA-Z0-9._:/-]+$/.test(reviewerModel)) return err('Invalid reviewer model ID.');
      const reasoningLevel = normaliseReasoningLevel(body?.reasoningLevel);
      const run = createRun({
        conversationId: conversation.id, mode, prompt, executorModel,
        reviewerModel: mode === 'persistent' ? reviewerModel : null,
        durationHours, reasoningLevel,
        planMode: Boolean(body?.planMode) && mode !== 'chat'
      });
      appendMessage({ conversationId: conversation.id, runId: run.id, role: 'user', content: prompt });
      emitEvent(run.id, 'queued', { mode, model: executorModel, reviewer_model: mode === 'persistent' ? reviewerModel : null });
      // Keep the DO alive for the background run; the alarm watchdog
      // resumes persistent runs if the isolate is evicted.
      ctx.waitUntil?.(Promise.resolve().then(() => startBackgroundRun(run.id)));
      ctx.scheduleAlarm?.();
      return json({ runId: run.id, conversationId: conversation.id, run }, 202);
    }

    if (seg[0] === 'api' && seg[1] === 'runs' && seg[2]) {
      const runId = decodeURIComponent(seg[2]);
      const sub = seg[3];
      if (!sub && method === 'GET') {
        const run = getRun(runId);
        if (!run) return err('Run not found.', 404);
        return json({ run });
      }
      if (sub === 'action' && method === 'POST') {
        try {
          const run = await controlRun(runId, body?.action);
          ctx.scheduleAlarm?.();
          return json({ run });
        } catch (error) { return err(error.message, 400); }
      }
      if (sub === 'events' && seg[4] === 'history' && method === 'GET') {
        const run = getRun(runId);
        if (!run) return err('Run not found.', 404);
        // ?after=<id> is the polling fallback while the WebSocket is down:
        // only events newer than the client's last seen id.
        const afterParam = url.searchParams.get('after');
        const rows = afterParam !== null
          ? db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT 400')
            .all(run.id, Math.max(0, Number(afterParam) || 0))
          : db.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY id DESC LIMIT 400').all(run.id).reverse();
        const events = rows.map(({ id, type, data_json, created_at }) => ({ event_id: id, type, ...JSON.parse(data_json), created_at }));
        return json({ events, lastEventId: rows.length ? rows[rows.length - 1].id : Math.max(0, Number(afterParam) || 0) });
      }
      if (sub === 'events' && method === 'GET') {
        const run = getRun(runId);
        if (!run) return err('Run not found.', 404);
        const requestedAfter = Number(request.headers.get('last-event-id') || url.searchParams.get('after') || 0);
        let lastId = Number.isFinite(requestedAfter) ? Math.max(0, requestedAfter) : 0;
        const encoder = new TextEncoder();
        let timer = null;
        const stream = new ReadableStream({
          start(controller) {
            const writeEvents = () => {
              try {
                const events = db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT 200').all(run.id, lastId);
                for (const event of events) {
                  lastId = event.id;
                  controller.enqueue(encoder.encode(`id: ${event.id}\ndata: ${JSON.stringify({ event_id: event.id, type: event.type, ...JSON.parse(event.data_json), created_at: event.created_at })}\n\n`));
                }
                if (!events.length) controller.enqueue(encoder.encode(': keep-alive\n\n'));
              } catch { clearInterval(timer); }
            };
            writeEvents();
            timer = setInterval(writeEvents, 700);
          },
          cancel() { clearInterval(timer); }
        });
        return new Response(stream, {
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' }
        });
      }
    }

    if (path === '/api/workspace/tree' && method === 'GET') {
      try {
        const data = await withWorkspace(url.searchParams.get('conversationId'), (environment) =>
          listWorkspaceFiles(environment, url.searchParams.get('path') || '.', url.searchParams.get('depth') || 4));
        return json(data);
      } catch (error) { return err(error.message, 400); }
    }
    if (path === '/api/workspace/file' && method === 'GET') {
      try {
        const data = await withWorkspace(url.searchParams.get('conversationId'), (environment) =>
          readWorkspaceFile(environment, url.searchParams.get('path') || ''));
        return json(data);
      } catch (error) { return err(error.message, 400); }
    }
    if (path === '/api/workspace/file' && method === 'PUT') {
      try {
        const data = await withWorkspace(body?.conversationId, (environment) =>
          writeWorkspaceFile(environment, body?.path || '', body?.content || ''));
        return json(data);
      } catch (error) { return err(error.message, 400); }
    }
    if (path === '/api/workspace/terminal' && method === 'POST') {
      const command = String(body?.command || '').trim();
      if (!command) return err('Command is required.');
      if (command.length > 4000) return err('Command is too long.', 413);
      try {
        const data = await withWorkspace(body?.conversationId, (environment) =>
          runSandboxCommand(environment, command, { cwd: body?.cwd || undefined, timeoutMs: Math.min(120000, Math.max(1000, Number(body?.timeoutMs) || 60000)) }));
        return json(data);
      } catch (error) { return err(error.message, 400); }
    }

    if (path === '/api/mcp-servers' && method === 'GET') {
      return json({ servers: db.prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC').all().map(publicMcpServer) });
    }
    if (path === '/api/mcp-servers' && method === 'POST') {
      try {
        const data = normalizeMcpServer(body);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        db.prepare('INSERT INTO mcp_servers (id,name,url,headers_json,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
          .run(id, data.name, data.url, JSON.stringify(data.headers), data.enabled, now, now);
        return json({ server: publicMcpServer(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id)) }, 201);
      } catch (e) { return err(e.message, 400); }
    }
    if (seg[0] === 'api' && seg[1] === 'mcp-servers' && seg[2]) {
      const id = decodeURIComponent(seg[2]);
      const row = db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id);
      if (seg[3] === 'test' && method === 'POST') {
        if (!row) return err('MCP server not found.', 404);
        try {
          const result = await testMcpServer({ url: row.url, headers: JSON.parse(row.headers_json || '{}') });
          db.prepare('UPDATE mcp_servers SET last_status=?,last_tools_json=?,last_tested_at=?,updated_at=? WHERE id=?')
            .run('connected', JSON.stringify(result.tools), new Date().toISOString(), new Date().toISOString(), row.id);
          return json(result);
        } catch (e) {
          db.prepare('UPDATE mcp_servers SET last_status=?,last_tested_at=?,updated_at=? WHERE id=?')
            .run('error: ' + e.message.slice(0, 240), new Date().toISOString(), new Date().toISOString(), row.id);
          return err(e.message, 502);
        }
      }
      if (method === 'PATCH') {
        if (!row) return err('MCP server not found.', 404);
        try {
          const data = normalizeMcpServer({
            name: body?.name ?? row.name, url: body?.url ?? row.url,
            headers: body?.headers ?? JSON.parse(row.headers_json || '{}'),
            enabled: body?.enabled ?? Boolean(row.enabled)
          });
          db.prepare('UPDATE mcp_servers SET name=?,url=?,headers_json=?,enabled=?,updated_at=? WHERE id=?')
            .run(data.name, data.url, JSON.stringify(data.headers), data.enabled, new Date().toISOString(), row.id);
          return json({ server: publicMcpServer(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(row.id)) });
        } catch (e) { return err(e.message, 400); }
      }
      if (method === 'DELETE') {
        const r = db.prepare('DELETE FROM mcp_servers WHERE id=?').run(id);
        return r.changes ? json({ ok: true }) : err('MCP server not found.', 404);
      }
    }

    if (path === '/api/memory' && method === 'GET') {
      try {
        const query = String(url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
        const options = { kind: url.searchParams.get('kind') || null, limit: url.searchParams.get('limit') || 100, offset: url.searchParams.get('offset') || 0 };
        return json(query ? searchMemory(query, options) : listMemory(options));
      } catch (e) { return err(e.message, 400); }
    }
    if (path === '/api/memory' && method === 'POST') {
      try { return json(addMemory(body || {}, { source: 'ui' }), 201); }
      catch (e) { return err(e.message, 400); }
    }
    if (seg[0] === 'api' && seg[1] === 'memory' && seg[2]) {
      const id = decodeURIComponent(seg[2]);
      try {
        if (method === 'GET') return json(readMemory(id));
        if (method === 'PATCH') return json(updateMemory(id, body || {}));
        if (method === 'DELETE') return json(deleteMemory(id));
      } catch (e) { return err(e.message, method === 'GET' ? 404 : 400); }
    }

    if (path === '/api/tools' && method === 'GET') {
      return json({ tools: toolCatalog(), secrets: integrationSecretStatus() });
    }
    if (path === '/api/integrations' && method === 'GET') {
      return json({ secrets: integrationSecretStatus() });
    }
    if (path === '/api/integrations/secrets' && method === 'POST') {
      try { return json({ secret: saveEncryptedSecret(body?.name, body?.value), secrets: integrationSecretStatus() }); }
      catch (e) { return err(e.message, 400); }
    }
    if (seg[0] === 'api' && seg[1] === 'integrations' && seg[2] === 'secrets' && seg[3] && method === 'DELETE') {
      return json({ ...deleteEncryptedSecret(decodeURIComponent(seg[3])), secrets: integrationSecretStatus() });
    }
    if (seg[0] === 'api' && seg[1] === 'integrations' && seg[2] && seg[3] === 'action' && method === 'POST') {
      try { return json({ result: await integrationAction(seg[2], body?.action, body?.params || {}) }); }
      catch (e) { return err(e.message, 502); }
    }

    return err('API route not found.', 404);
  } catch (error) {
    console.error('AgentForge API error', error);
    return err(error instanceof Error ? error.message : 'Internal error.', 500);
  }
}

// WebSocket live events (same protocol as the Node host): client sends
// {type:'subscribe', runId, after} and {type:'ping', after}; server streams
// {type:'event'|'message'|'subscribed'|'pong'}.
//
// Hibernation: sockets are accepted with ctx.acceptWebSocket(), so they
// survive Durable Object eviction — but the in-memory listeners below do
// not. That was the "live connection interrupted" bug: after eviction the
// socket stayed open with nobody forwarding events, and the client never
// resent subscribe. Fix: persist the subscription in the socket attachment
// (serializeAttachment survives hibernation) and re-attach every hibernated
// socket on DO boot (restoreLiveSockets) and on any client message
// (handleLiveSocketMessage, incl. the 25s heartbeat ping).
const liveSockets = new Map(); // socket -> { subscriptions:Set, cleanup }

function liveSend(socket, payload) {
  try { socket.send(JSON.stringify(payload)); return true; } catch { return false; }
}

export function attachLiveSocket(socket) {
  let state = liveSockets.get(socket);
  if (state) return state;
  const subscriptions = new Set();
  const unsubscribeEvent = onRunEvent((event) => {
    if (subscriptions.has(event.run_id) && !liveSend(socket, { type: 'event', event })) detachLiveSocket(socket);
  });
  const unsubscribeMessage = onRunMessage((message) => {
    if (subscriptions.has(message.run_id) && !liveSend(socket, { type: 'message', message })) detachLiveSocket(socket);
  });
  state = { subscriptions, cleanup: () => { unsubscribeEvent(); unsubscribeMessage(); } };
  liveSockets.set(socket, state);
  return state;
}

export function detachLiveSocket(socket) {
  const state = liveSockets.get(socket);
  if (!state) return;
  liveSockets.delete(socket);
  state.cleanup();
}

export function subscribeLiveSocket(socket, runId, after = 0) {
  const run = getRun(runId);
  if (!run) { liveSend(socket, { type: 'error', error: 'Run not found.' }); return false; }
  const state = attachLiveSocket(socket);
  state.subscriptions.add(run.id);
  const from = Math.max(0, Number(after) || 0);
  const rows = db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT 1000').all(run.id, from);
  for (const row of rows) {
    liveSend(socket, { type: 'event', event: { event_id: row.id, run_id: run.id, type: row.type, ...JSON.parse(row.data_json), created_at: row.created_at } });
  }
  const lastEventId = rows.at(-1)?.id || from;
  // Attachment survives hibernation; the next DO instance restores from it.
  try { socket.serializeAttachment?.({ runId: run.id, after: lastEventId }); } catch { /* non-DO socket */ }
  liveSend(socket, { type: 'subscribed', runId: run.id, lastEventId });
  return true;
}

// Called for every message on a hibernated socket (DO webSocketMessage)
// and for live sockets. Never closes the socket to force a reconnect.
export function handleLiveSocketMessage(socket, data) {
  let message;
  try { message = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); }
  catch { liveSend(socket, { type: 'error', error: 'Invalid WebSocket message.' }); return; }
  if (message.type === 'ping') {
    // Heartbeat: re-attach if this instance lost the listeners, refresh
    // the attachment cursor, and answer so the client watchdog stays quiet.
    let attachment = null;
    try { attachment = socket.deserializeAttachment?.(); } catch { /* ignore */ }
    const runId = typeof message.runId === 'string' ? message.runId : attachment?.runId;
    const after = Math.max(0, Number(message.after) || 0);
    if (runId && !liveSockets.get(socket)?.subscriptions.has(runId)) {
      subscribeLiveSocket(socket, runId, after);
    } else if (runId) {
      try { socket.serializeAttachment?.({ runId, after }); } catch { /* ignore */ }
    }
    liveSend(socket, { type: 'pong', after });
    return;
  }
  if (message.type === 'subscribe' && typeof message.runId === 'string') {
    subscribeLiveSocket(socket, message.runId, message.after);
  }
}

// Re-register listeners for sockets that survived DO eviction, replaying
// anything missed since their attachment cursor (client dedupes by id).
export function restoreLiveSockets(sockets) {
  let restored = 0;
  for (const socket of sockets || []) {
    try {
      const attachment = socket.deserializeAttachment?.();
      attachLiveSocket(socket);
      if (attachment?.runId) {
        if (subscribeLiveSocket(socket, attachment.runId, attachment.after)) restored += 1;
      }
    } catch { /* socket already gone */ }
  }
  return restored;
}

export async function handleWebSocket(socket, request) {
  if (!(await isAuthenticated(request))) {
    socket.close(4401, 'Authentication required.');
    return;
  }
  attachLiveSocket(socket);
  socket.addEventListener('message', (event) => handleLiveSocketMessage(socket, event.data));
  socket.addEventListener('close', () => detachLiveSocket(socket));
  socket.addEventListener('error', () => detachLiveSocket(socket));
}
