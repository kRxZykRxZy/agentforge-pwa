import { Daytona } from '@daytona/sdk';
import { buildWorkspaceImage, isMissingBashError, safeDaytonaDetail, WORKSPACE_SETUP_COMMAND } from './daytona-image.js';
// POSIX path helpers (sandbox paths are always Linux); avoids node:path
// so this module bundles for Cloudflare Workers.
const path = {
  sep: '/',
  resolve(base, input) {
    const parts = (String(input).startsWith('/') ? String(input) : `${base}/${input}`).split('/');
    const out = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return '/' + out.join('/');
  },
  relative(from, to) {
    return String(to).startsWith(from + '/') ? String(to).slice(from.length + 1) : (String(to) === from ? '' : String(to));
  },
  basename(p) { return String(p).split('/').filter(Boolean).pop() || ''; },
  dirname(p) { const i = String(p).lastIndexOf('/'); return i <= 0 ? '/' : String(p).slice(0, i); },
  posix: { dirname(p) { const i = String(p).lastIndexOf('/'); return i < 0 ? '.' : (String(p).slice(0, i) || '/'); } }
};
import { db, setConversationSandbox } from './db.js';
import { normalizeDaytonaApiKey, daytonaErrorStatus, isDaytonaAccessError, isDaytonaAuthError } from './daytona-auth.js';
import { getOrCreateConversationSandbox, isUsableSandboxState, prepareSandboxReplacingBashless, ensureShellSession, executeSessionCommandWithRecovery, withDeadline, enqueueSessionCommand, isCommandTimeoutError, isContainerIpError, recoverWedgedSession, assertSandboxLimit, sandboxLimitInfo, sandboxLimitFromEnv, deleteSandboxCompletely, SandboxLimitError, createSandboxActivityTracker, sandboxPauseBlockReason, SANDBOX_PAUSE_BLOCKING_RUN_STATUSES } from './daytona-sandbox.js';

export { SandboxLimitError };

// Daytona v0 (daytona.io / app.daytona.io) — NOT the v2 platform at
// daytona.com. The configured DAYTONA_API_KEY is a daytona.io organization
// key, so every call goes through the SDK's `v0` namespace with the v0 API
// URL. The v2 namespace (api.daytona.com) rejects this key with HTTP 401.
const DAYTONA_API_URL = process.env.DAYTONA_V0_API_URL || 'https://app.daytona.io/api';
const WORKSPACE = '/workspace';
const SESSION_ID = 'agentforge-shell';
// v0 resources are plain cpu cores / GiB.
const SANDBOX_RESOURCES = { cpu: 2, memory: 4, disk: 10 };
const contexts = new Map();
const locks = new Map();
// In-flight sandbox operations per conversation. Idle auto-pause must
// never stop a sandbox while a run/tool is using it (see
// sandboxPauseBlockReason); every operation below registers here.
const sandboxActivity = createSandboxActivityTracker();

async function withSandboxActivity(conversationId, callback) {
  let end = sandboxActivity.begin(conversationId);
  while (!end) {
    // A pause is in progress: wait for it, then register. Callers that
    // need a started sandbox re-check/restart state after this.
    await sandboxActivity.waitForPause(conversationId);
    end = sandboxActivity.begin(conversationId);
  }
  try {
    return await callback();
  } finally {
    end();
  }
}
let client;
let authCheckCache = null;
let authCheckPromise = null;

function getClient() {
  const apiKey = normalizeDaytonaApiKey(process.env.DAYTONA_API_KEY);
  if (!apiKey) {
    throw new Error('DAYTONA_API_KEY is not configured on the AgentForge backend.');
  }
  // Pass the Render secret explicitly so the SDK cannot select a different
  // credential source from its environment/configuration fallback. The v0
  // namespace always targets app.daytona.io/api (DAYTONA_V0_API_URL is the
  // only override, dev/non-prod); SDK 2.x refuses an apiUrl config field,
  // and DAYTONA_API_URL is ignored for v0, so this key can never be sent
  // to daytona.com through this client.
  const target = process.env.DAYTONA_TARGET || undefined;
  client ||= new Daytona({ apiKey, ...(target ? { target } : {}) }).v0;
  return client;
}

export async function checkDaytonaAuth({ force = false } = {}) {
  const apiKey = normalizeDaytonaApiKey(process.env.DAYTONA_API_KEY);
  if (!apiKey) return { configured: false, authenticated: false, status: 'missing' };
  if (!force && authCheckCache && Date.now() - authCheckCache.checkedAt < 30000) return authCheckCache.result;
  if (authCheckPromise) return authCheckPromise;
  authCheckPromise = (async () => {
    try {
      // v0 has no current-key endpoint; listing sandboxes is the cheapest
      // authenticated call and proves the daytona.io key is accepted.
      // Direct HTTPS with a hard timeout so /api/status never hangs on it.
      const probe = await fetch(`${DAYTONA_API_URL}/sandbox?limit=1`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000)
      });
      if (!probe.ok) {
        const error = new Error(`Daytona auth probe failed (HTTP ${probe.status})`);
        error.statusCode = probe.status;
        throw error;
      }
      const result = {
        configured: true,
        authenticated: true,
        status: 'authenticated',
        apiUrl: DAYTONA_API_URL
      };
      authCheckCache = { checkedAt: Date.now(), result };
      return result;
    } catch (error) {
      const status = daytonaErrorStatus(error);
      const result = { configured: true, authenticated: false, status: status === 401 ? 'rejected' : 'error', httpStatus: status };
      authCheckCache = { checkedAt: Date.now(), result };
      return result;
    } finally {
      authCheckPromise = null;
    }
  })();
  return authCheckPromise;
}

function friendlyDaytonaError(error, stage) {
  const status = daytonaErrorStatus(error);
  console.error('[Daytona] operation failed', {
    stage,
    name: typeof error?.name === 'string' ? error.name : 'Error',
    status,
    code: typeof error?.code === 'string' ? error.code.slice(0, 80) : undefined,
    requestId: typeof error?.requestId === 'string' ? error.requestId.slice(0, 120) : undefined,
    message: safeDaytonaDetail(error?.message || error, 300)
  });
  if (isDaytonaAuthError(error)) {
    return new Error('Daytona authentication failed (HTTP 401). The DAYTONA_API_KEY configured on Render was rejected. Replace it with a current organization API key from app.daytona.io/dashboard/keys (write:sandboxes permission), with no quotes or Bearer prefix, then redeploy.');
  }
  if (status === 403 || error?.name === 'DaytonaAuthorizationError') {
    return new Error('Daytona denied sandbox access (HTTP 403). The API key needs write:sandboxes permission in its organization.');
  }
  return error;
}

// Serialize sandbox creation globally so two conversations cannot both
// pass the limit check and create a 4th sandbox at the same time.
let creationChain = Promise.resolve();
function withSandboxCreationLock(callback) {
  const run = creationChain.catch(() => undefined).then(callback);
  creationChain = run.catch(() => undefined);
  return run;
}

async function listAllSandboxes(daytona) {
  const sandboxes = [];
  for await (const sandbox of daytona.list()) sandboxes.push(sandbox);
  return sandboxes;
}

// Throws SandboxLimitError when 3 AgentForge sandboxes already exist in
// any state (started/stopped/paused/archived/...). Reusing an existing
// sandbox never calls this.
async function assertCanCreateSandbox(daytona) {
  return assertSandboxLimit(await listAllSandboxes(daytona), sandboxLimitFromEnv());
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

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
export { shellQuote };

// Server-side credential injection: secrets exist only inside a subshell
// for one command, never persist in the shell session, and every value
// (plus its URL-encoded form) is masked from streamed/final output.
export function maskSecretValues(text, secrets = {}) {
  let out = String(text ?? '');
  for (const value of Object.values(secrets)) {
    const v = String(value || '');
    if (v.length < 4) continue;
    out = out.split(v).join('••••••••');
    const encoded = encodeURIComponent(v);
    if (encoded !== v) out = out.split(encoded).join('••••••••');
  }
  return out;
}
export function buildSecretCommand(command, secrets = {}) {
  const entries = Object.entries(secrets).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && String(v || ''));
  if (!entries.length) return String(command);
  const exports = entries.map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('; ');
  return `( ${exports}; ${command} )`;
}

function safeWorkspacePath(input = '.') {
  const resolved = path.resolve(WORKSPACE, String(input || '.'));
  if (resolved !== WORKSPACE && !resolved.startsWith(`${WORKSPACE}${path.sep}`)) {
    throw new Error('Workspace paths must stay inside /workspace.');
  }
  return resolved;
}

async function ensureSandboxReady(sandbox) {
  // Cached state goes stale (pause/stop/toolbox recycle between turns):
  // refresh first, start if stopped/paused/archived, then wait until
  // started so the toolbox has a container IP to resolve. Skipping the
  // refresh is how shell calls died with "failed to resolve container
  // IP" against a sandbox that was no longer actually started.
  await withDeadline(
    Promise.resolve().then(() => sandbox.refreshData?.()), 30000, 'Refreshing sandbox state'
  ).catch(() => undefined);
  if (['paused', 'stopped', 'archived'].includes(sandbox.state)) {
    await sandbox.start(300);
  }
  if (sandbox.state !== 'started') {
    await sandbox.waitUntilStarted(300);
    await withDeadline(
      Promise.resolve().then(() => sandbox.refreshData?.()), 30000, 'Refreshing sandbox state'
    ).catch(() => undefined);
  }
  if (['paused', 'stopped', 'archived'].includes(sandbox.state)) {
    // Wait returned but it fell back to stopped: restart once.
    await sandbox.start(300);
    await sandbox.waitUntilStarted(300);
  }
  return sandbox.state;
}

async function ensureToolsInstalled(sandbox) {
  let setup;
  try {
    // Run from '/' and let the command create /workspace: a fresh
    // custom-image sandbox has no /workspace, and exec with a missing
    // cwd fails as "fork/exec /usr/bin/bash: no such file or directory".
    setup = await sandbox.process.executeCommand(WORKSPACE_SETUP_COMMAND, '/', undefined, 600);
  } catch (error) {
    // Sandboxes created from the old slim image have no /usr/bin/bash and
    // cannot be repaired in place (the toolbox needs bash to run anything,
    // including an installer). Tag it so the caller replaces the sandbox.
    console.error('[Daytona] workspace setup command failed', {
      sandboxId: sandbox.id,
      message: safeDaytonaDetail(error?.message || error)
    });
    if (isMissingBashError(error)) error.missingBash = true;
    throw error;
  }
  if (setup.exitCode !== undefined && setup.exitCode !== 0) {
    const detail = setup.result || setup.artifacts?.stdout || setup.artifacts?.stderr || 'sandbox setup failed';
    console.error('[Daytona] workspace setup exited non-zero', {
      sandboxId: sandbox.id,
      exitCode: setup.exitCode,
      detail: safeDaytonaDetail(detail)
    });
    const error = new Error(`Could not prepare the Daytona workspace: ${detail}`);
    if (isMissingBashError(detail)) error.missingBash = true;
    throw error;
  }
}

export async function getConversationEnvironment(conversationId) {
  // Register before taking the conversation lock so a pause queued on
  // the same lock sees this setup as in flight and backs off.
  return withSandboxActivity(conversationId, () => getConversationEnvironmentNow(conversationId));
}

async function getConversationEnvironmentNow(conversationId) {
  if (!conversationId) throw new Error('A conversation ID is required to open a Daytona workspace.');
  let stage = 'load_conversation';
  try { return await withConversationLock(conversationId, async () => {
    const row = db.prepare('SELECT id, mode, daytona_sandbox_id, daytona_session_id FROM conversations WHERE id = ?').get(conversationId);
    if (!row) throw new Error('Conversation not found.');
    if (row.mode === 'chat') throw new Error('Chat mode does not have a Daytona workspace.');

    const cached = contexts.get(conversationId);
    // Fast path: an environment verified moments ago (segment resume,
    // next cycle) needs no refreshData + getSession round-trips — each
    // is a Worker subrequest. Stale-session/container-IP recovery in
    // the command path still handles a sandbox that died meanwhile.
    if (cached?.prepared && cached.sandbox?.state === 'started'
      && Date.now() - (cached.readyAt || 0) < 45000) {
      return cached;
    }
    stage = 'initialize_client';
    const daytona = getClient();
    let sandbox = cached?.sandbox || null;

    if (!sandbox && row.daytona_sandbox_id) {
      stage = 'retrieve_existing_sandbox';
      try {
        sandbox = await daytona.get(row.daytona_sandbox_id);
      } catch (error) {
        if (!isDaytonaAccessError(error)) throw error;
        // A sandbox ID restored from Supabase may belong to an old Daytona
        // organization/key (or the old daytona.com v2 platform). If the current key itself is valid, drop the stale
        // reference and create a fresh sandbox instead of failing forever.
        const auth = await checkDaytonaAuth({ force: true });
        if (!auth.authenticated) throw error;
        console.warn('[Daytona] stored sandbox is inaccessible with the current key; creating a replacement', { status: daytonaErrorStatus(error) });
        setConversationSandbox(conversationId, null, null);
        row.daytona_sandbox_id = null;
        row.daytona_session_id = null;
        sandbox = null;
      }
    }

    if (sandbox && !isUsableSandboxState(sandbox.state)) {
      // Stored/cached sandbox is destroyed or in an error state; drop the
      // reference so a replacement is created below.
      console.warn('[Daytona] stored sandbox is unusable; creating a replacement', { state: sandbox.state });
      contexts.delete(conversationId);
      setConversationSandbox(conversationId, null, null);
      row.daytona_sandbox_id = null;
      row.daytona_session_id = null;
      sandbox = null;
    }

    // Prebuilt full Node image with bash/tools (see daytona-image.js);
    // autoStop/autoArchive/autoDelete disabled so the workspace persists
    // across turns until explicitly deleted.
    const createParams = (name) => ({
      name,
      image: buildWorkspaceImage(),
      language: 'typescript',
      resources: SANDBOX_RESOURCES,
      labels: { app: 'agentforge', conversation: String(conversationId) },
      autoStopInterval: 0,
      autoArchiveInterval: 0,
      autoDeleteInterval: -1
    });

    if (!sandbox) {
      stage = 'create_sandbox';
      // Reuse an existing agentforge-<conversationId> sandbox when the DB
      // link was lost (failed setup, snapshot restore, concurrent create)
      // instead of failing with "Sandbox with name ... already exists".
      // This path is shared by Agent and Persistent modes.
      const result = await withSandboxCreationLock(() =>
        getOrCreateConversationSandbox(daytona, conversationId, createParams, {
          beforeCreate: () => assertCanCreateSandbox(daytona)
        }));
      sandbox = result.sandbox;
      if (result.reused) {
        console.warn('[Daytona] reusing existing sandbox for conversation', { name: result.name, mode: row.mode });
      }
      // Persist the link immediately: if start/tool setup fails after
      // this point, the next attempt must find this sandbox by ID rather
      // than trying to create the same name again.
      setConversationSandbox(conversationId, sandbox.id, row.daytona_session_id || null);
      row.daytona_sandbox_id = sandbox.id;
    }

    // Start + tool setup + shell session, replacing the sandbox whenever
    // it turns out to have no /usr/bin/bash (old slim image; the toolbox
    // cannot run anything to repair it). This loops with every broken
    // sandbox excluded: several bashless sandboxes can exist for one
    // conversation, and replacing only once handed back another bashless
    // sandbox and failed the retry with the same fork/exec error.
    let session = null;
    const prepareCandidate = async (candidate) => {
        session = null;
        stage = 'start_sandbox';
        await withDeadline(ensureSandboxReady(candidate), 330000, 'Starting Daytona sandbox');
        stage = 'install_workspace_tools';
        if (cached?.sandbox?.id !== candidate.id || !cached?.prepared) {
          await withDeadline(ensureToolsInstalled(candidate), 150000, 'Preparing Daytona workspace');
        }
        stage = 'connect_shell_session';
        const wantedSessionId = /^[A-Za-z0-9_-]{1,64}$/.test(
          (cached?.sandbox?.id === candidate.id ? cached.session?.id : null) || row.daytona_session_id || '')
          ? ((cached?.sandbox?.id === candidate.id ? cached.session?.id : null) || row.daytona_session_id)
          : SESSION_ID;
        stage = 'create_shell_session';
        const ensured = await withDeadline(ensureShellSession(candidate.process, wantedSessionId), 30000, 'Connecting shell session');
        session = { id: ensured.id };
        if (ensured.created) {
          await withDeadline(candidate.process.executeSessionCommand(session.id, {
            command: `cd ${WORKSPACE} && export HOME=/root`
          }, 60), 70000, 'Initialising shell session');
        }
    };
    sandbox = await prepareSandboxReplacingBashless(sandbox, {
      maxReplacements: 2,
      isMissingBash: (error) => Boolean(error?.missingBash) || isMissingBashError(error) || Boolean(error?.containerIp),
      prepare: async (candidate) => {
        try {
          await prepareCandidate(candidate);
        } catch (error) {
          if (!isContainerIpError(error)) throw error;
          console.warn('[Daytona] container IP unresolved; refreshing/restarting sandbox and retrying', {
            sandboxId: candidate.id, state: candidate.state
          });
          await new Promise((resolve) => setTimeout(resolve, 3000));
          await withDeadline(ensureSandboxReady(candidate), 330000, 'Restarting Daytona sandbox')
            .catch(() => undefined);
          try {
            await prepareCandidate(candidate);
          } catch (retryError) {
            if (isContainerIpError(retryError)) retryError.containerIp = true;
            throw retryError;
          }
        }
      },
      replace: async (broken, excludeIds) => {
        console.warn('[Daytona] sandbox unusable (bash/container IP); replacing it', { sandboxId: broken.id, state: broken.state, excluded: excludeIds.length });
        contexts.delete(conversationId);
        stage = 'replace_bashless_sandbox';
        // Delete the broken sandbox FIRST: it counts toward the 3-sandbox
        // limit, so creating the replacement before deleting it would be
        // refused (or briefly exceed the cap) when already at the limit.
        await deleteSandboxCompletely(broken, {
          refresh: () => daytona.get(broken.id)
        }).catch(() => undefined);
        const result = await withSandboxCreationLock(() =>
          getOrCreateConversationSandbox(daytona, conversationId, createParams, {
            excludeIds,
            beforeCreate: () => assertCanCreateSandbox(daytona)
          }));
        setConversationSandbox(conversationId, result.sandbox.id, null);
        row.daytona_sandbox_id = result.sandbox.id;
        row.daytona_session_id = null;
        return result.sandbox;
      }
    });

    stage = 'save_sandbox_reference';
    setConversationSandbox(conversationId, sandbox.id, session.id);
    const environment = { sandbox, session, conversationId, prepared: true, readyAt: Date.now() };
    contexts.set(conversationId, environment);
    return environment;
  }); } catch (error) {
    throw friendlyDaytonaError(error, stage);
  }
}

export async function runSandboxCommand(environment, command, options = {}) {
  // Activity spans the queue wait too: a queued command is still a tool
  // the sandbox must stay up for. One shell session = one command at a
  // time (see enqueueSessionCommand).
  return withSandboxActivity(environment?.conversationId, () =>
    enqueueSessionCommand(environment, () => runSandboxCommandNow(environment, command, options)));
}

async function runSandboxCommandNow(environment, command, {
  cwd,
  timeoutMs = 120000,
  signal,
  onOutput,
  secrets = {},
  _ipRetried = false
} = {}) {
  const startedAt = Date.now();
  const workingDirectory = cwd ? safeWorkspacePath(cwd) : null;
  const inner = workingDirectory ? `cd ${shellQuote(workingDirectory)} && ${command}` : String(command);
  const source = buildSecretCommand(inner, secrets);
  const maskedOnOutput = onOutput && Object.keys(secrets).length
    ? (chunk) => onOutput({ ...chunk, text: maskSecretValues(chunk.text, secrets) })
    : onOutput;
  const seconds = Math.max(1, Math.ceil(Number(timeoutMs) / 1000));
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Command cancelled.');
  let result;
  const heartbeat = setInterval(() => {
    console.warn('[Daytona] shell command still running', {
      conversationId: environment.conversationId || null,
      sessionId: environment.session?.id || null,
      elapsedMs: Date.now() - startedAt,
      timeoutMs
    });
  }, 30000);
  heartbeat.unref?.();
  try {
    result = await executeSessionCommandWithRecovery(environment, source, seconds, {
      signal,
      hardDeadlineMs: Number(timeoutMs) + 20000,
      onWedgedSession: (wedgedId) => {
        console.warn('[Daytona] shell session wedged/timed out; killing and recreating it', {
          conversationId: environment.conversationId || null, sessionId: wedgedId
        });
      },
      initCommand: `cd ${WORKSPACE} && export HOME=/root`,
      onStaleSession: (staleId) => {
        console.warn('[Daytona] shell session not found; recreating it', { sessionId: staleId });
        // Clear the stale stored ID before recreating so a crash here
        // cannot resurrect it on the next attempt.
        if (environment.conversationId) {
          setConversationSandbox(environment.conversationId, environment.sandbox.id, null);
        }
      },
      onSessionReady: (session) => {
        if (environment.conversationId) {
          setConversationSandbox(environment.conversationId, environment.sandbox.id, session.id);
        }
      }
    });
  } catch (error) {
    if (isContainerIpError(error) && !_ipRetried) {
      // Toolbox could not resolve the container IP: sandbox likely
      // stopped/paused/recycled since the environment was cached.
      // Refresh, restart if needed, wait for started, fresh session,
      // then retry the command once (it never ran).
      console.warn('[Daytona] container IP unresolved during shell command; restarting sandbox and retrying', {
        conversationId: environment.conversationId || null,
        sandboxId: environment.sandbox.id, state: environment.sandbox.state
      });
      clearInterval(heartbeat);
      await withDeadline(ensureSandboxReady(environment.sandbox), 330000, 'Restarting Daytona sandbox');
      await recoverWedgedSession(environment, {
        initCommand: `cd ${WORKSPACE} && export HOME=/root`,
        onSessionReady: (session) => {
          if (environment.conversationId) {
            setConversationSandbox(environment.conversationId, environment.sandbox.id, session.id);
          }
        }
      });
      return runSandboxCommandNow(environment, command, { cwd, timeoutMs, signal, onOutput, secrets, _ipRetried: true });
    }
    if (isCommandTimeoutError(error)) {
      return {
        exit_code: null, signal: null, stdout: '',
        stderr: 'Command timed out and its shell session was killed and recreated, so later commands are not blocked. ' +
          'For servers/tunnels, start them in the background (nohup ... > /tmp/app.log 2>&1 &) instead of running them in the foreground.',
        duration_ms: Date.now() - startedAt, timed_out: true,
        session_recovered: Boolean(error.sessionRecovered), output_truncated: false
      };
    }
    if (Object.keys(secrets).length && error instanceof Error) error.message = maskSecretValues(error.message, secrets);
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
  const stdout = maskSecretValues(result.stdout ?? result.output ?? '', secrets);
  const stderr = maskSecretValues(result.stderr || '', secrets);
  if (stdout) maskedOnOutput?.({ stream: 'stdout', text: stdout });
  if (stderr) maskedOnOutput?.({ stream: 'stderr', text: stderr });
  return {
    exit_code: result.exitCode ?? null,
    signal: null,
    stdout,
    stderr,
    duration_ms: Date.now() - startedAt,
    timed_out: false,
    output_truncated: false
  };
}

export async function readWorkspaceFile(environment, inputPath) {
  return withSandboxActivity(environment?.conversationId, () => readWorkspaceFileNow(environment, inputPath));
}

async function readWorkspaceFileNow(environment, inputPath) {
  const absolute = safeWorkspacePath(inputPath);
  const base = path.basename(absolute);
  if (base.startsWith('.env') && base !== '.env.example') throw new Error('Environment files are hidden.');
  // One subrequest: download directly instead of shell-stat + download.
  // Every extra fetch counts against the Worker invocation's subrequest
  // budget (50 free plan), which long agent runs exhaust.
  let buffer;
  try {
    buffer = await environment.sandbox.fs.downloadFile(absolute);
  } catch (error) {
    if (daytonaErrorStatus(error) === 404 || /not found|no such file/i.test(String(error?.message || ''))) {
      throw new Error('File not found.');
    }
    throw error;
  }
  const size = buffer.length;
  if (size > 1024 * 1024) throw new Error('File is larger than 1 MB. Use shell commands to inspect it.');
  return { path: path.relative(WORKSPACE, absolute).split(path.sep).join('/'), content: buffer.toString('utf8'), size };
}

export async function writeWorkspaceFile(environment, inputPath, content) {
  return withSandboxActivity(environment?.conversationId, () => writeWorkspaceFileNow(environment, inputPath, content));
}

async function writeWorkspaceFileNow(environment, inputPath, content) {
  const absolute = safeWorkspacePath(inputPath);
  if (typeof content !== 'string') throw new Error('File content must be text.');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > 1024 * 1024) throw new Error('File content exceeds 1 MB.');
  // One subrequest on the normal path (parent dir already exists — true
  // for edit_file and most writes); only mkdir+retry when upload fails.
  try {
    await environment.sandbox.fs.uploadFile(Buffer.from(content, 'utf8'), absolute);
  } catch {
    await runSandboxCommand(environment, `mkdir -p ${shellQuote(path.dirname(absolute))}`, { timeoutMs: 30000 });
    await environment.sandbox.fs.uploadFile(Buffer.from(content, 'utf8'), absolute);
  }
  return { ok: true, path: path.relative(WORKSPACE, absolute).split(path.sep).join('/'), bytes };
}

export async function listWorkspaceFiles(environment, inputPath = '.', depth = 4) {
  return withSandboxActivity(environment?.conversationId, () => listWorkspaceFilesNow(environment, inputPath, depth));
}

async function listWorkspaceFilesNow(environment, inputPath = '.', depth = 4) {
  const absolute = safeWorkspacePath(inputPath);
  const maxDepth = Math.max(1, Math.min(6, Number(depth) || 4));
  const command = `find ${shellQuote(absolute)} -mindepth 1 -maxdepth ${maxDepth} \\( -type d \\( -name node_modules -o -name .git -o -name dist -o -name .cache \\) -prune \\) -o \\( -type f -name '.env*' ! -name '.env.example' -prune \\) -o -printf '%y\\t%p\\t%s\\n' | sort | head -500`;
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
  return withSandboxActivity(environment?.conversationId, () => searchWorkspaceFilesNow(environment, query));
}

async function searchWorkspaceFilesNow(environment, query) {
  const value = String(query || '').trim();
  if (!value) throw new Error('Search query is required.');
  const command = `grep -RniF --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=.cache --exclude='.env' --exclude='.env.*' -- ${shellQuote(value)} ${WORKSPACE} 2>/dev/null | head -100`;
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
    // Re-check inside the lock, immediately before pausing: checking in
    // the caller (sweeper query, file-browse finally) raced with a run
    // or tool starting in between and stopped the sandbox underneath
    // an active persistent run. Only a truly idle conversation pauses:
    // no queued/running run, no sandbox operation in flight.
    const placeholders = SANDBOX_PAUSE_BLOCKING_RUN_STATUSES.map(() => '?').join(', ');
    const runStatuses = db.prepare(
      `SELECT status FROM runs WHERE conversation_id = ? AND status IN (${placeholders})`
    ).all(conversationId, ...SANDBOX_PAUSE_BLOCKING_RUN_STATUSES).map((row) => row.status);
    const activeOperations = sandboxActivity.activeCount(conversationId);
    const blockReason = sandboxPauseBlockReason({ runStatuses, activeOperations });
    if (blockReason) {
      return { paused: false, reason: blockReason, activeOperations };
    }
    const endPause = sandboxActivity.tryBeginPause(conversationId);
    if (!endPause) return { paused: false, reason: 'active_tool', activeOperations };
    try {
      const row = db.prepare('SELECT daytona_sandbox_id FROM conversations WHERE id = ?').get(conversationId);
      if (!row?.daytona_sandbox_id) return { paused: false, reason: 'no_sandbox' };
      let sandbox = contexts.get(conversationId)?.sandbox || null;
      if (!sandbox) sandbox = await getClient().get(row.daytona_sandbox_id);
      await sandbox.refreshData();
      if (sandbox.state === 'started') {
        try { await sandbox.pause(180); }
        catch { await sandbox.stop(180); }
        await sandbox.refreshData();
      }
      return { paused: sandbox.state === 'paused' || sandbox.state === 'stopped', state: sandbox.state };
    } finally {
      endPause();
    }
  });
}

export async function pauseConversationSandboxIfIdle(conversationId) {
  if (!conversationId) return { paused: false, reason: 'no_conversation' };
  // The guard inside pauseConversationSandbox decides; no separate
  // check-then-pause here (that was the race).
  return pauseConversationSandbox(conversationId);
}

export async function terminateConversationCommands(conversationId) {
  const environment = contexts.get(conversationId);
  if (!environment) return;
  try {
    await withDeadline(environment.sandbox.process.deleteSession(environment.session.id), 15000, 'Terminating shell session');
  } catch (error) {
    console.warn('Could not terminate Daytona shell processes:', error?.message || error);
  }
  setConversationSandbox(conversationId, environment.sandbox.id, null);
  contexts.delete(conversationId);
}


export async function listManagedEnvironments() {
  try {
  const daytona = getClient();
  const linked = new Map(db.prepare('SELECT id, title, mode, daytona_sandbox_id, updated_at FROM conversations WHERE daytona_sandbox_id IS NOT NULL').all()
    .map((row) => [row.daytona_sandbox_id, row]));
  const environments = [];
  const all = [];
  // v0 list() is an async iterator over every sandbox in the organization.
  for await (const sandbox of daytona.list()) {
      all.push(sandbox);
      const name = String(sandbox.name || '');
      if (!name.startsWith('agentforge-')) continue;
      // Destroyed/deleted sandboxes are gone; listing them made Delete
      // look broken (the card stayed after a successful delete).
      if (['destroyed', 'deleted'].includes(String(sandbox.state || '').toLowerCase())) continue;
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
  environments.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return { environments, limit: sandboxLimitInfo(all, sandboxLimitFromEnv()) };
  } catch (error) { throw friendlyDaytonaError(error, 'list_environments'); }
}

export async function deleteManagedEnvironment(sandboxId) {
  try {
  const daytona = getClient();
  const linked = db.prepare('SELECT id FROM conversations WHERE daytona_sandbox_id = ?').get(sandboxId);
  const clearLink = () => {
    if (linked) {
      contexts.delete(linked.id);
      setConversationSandbox(linked.id, null, null);
    }
  };
  let sandbox;
  try {
    sandbox = await daytona.get(sandboxId);
  } catch (error) {
    // Already gone (deleted in Daytona dashboard / earlier delete): that
    // is success, and the stale DB link must not keep it listed.
    if (daytonaErrorStatus(error) === 404) {
      clearLink();
      return { deleted: true, alreadyGone: true, sandboxId };
    }
    throw error;
  }
  if (!String(sandbox.name || '').startsWith('agentforge-')) {
    throw new Error('Only AgentForge-managed Daytona sandboxes can be deleted here.');
  }
  if (linked) {
    // Only a live run blocks deletion. A paused persistent run used to
    // block forever; deleting its sandbox is allowed and it recreates
    // one on resume (subject to the sandbox limit).
    const active = db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND status IN ('queued', 'running') LIMIT 1").get(linked.id);
    if (active) throw new Error('Stop the active run before deleting its sandbox.');
  }
  const result = await deleteSandboxCompletely(sandbox, {
    refresh: () => daytona.get(sandboxId)
  });
  clearLink();
  return { deleted: true, alreadyGone: Boolean(result.alreadyGone), sandboxId };
  } catch (error) { throw friendlyDaytonaError(error, 'delete_environment'); }
}

import { parseSandboxResources } from './features.js';

export async function getSandboxResources(conversationId) {
  return withSandboxActivity(conversationId, () => getSandboxResourcesNow(conversationId));
}

async function getSandboxResourcesNow(conversationId) {
  const row = db.prepare('SELECT daytona_sandbox_id FROM conversations WHERE id = ?').get(conversationId);
  if (!row?.daytona_sandbox_id) return { state: 'none', resources: null };
  const cached = contexts.get(conversationId);
  const sandbox = cached?.sandbox?.id === row.daytona_sandbox_id
    ? cached.sandbox : await getClient().get(row.daytona_sandbox_id);
  await withDeadline(Promise.resolve().then(() => sandbox.refreshData?.()), 20000, 'Refreshing sandbox state')
    .catch(() => undefined);
  if (sandbox.state !== 'started') return { state: sandbox.state || 'unknown', resources: null };
  const command = [
    'echo "LOAD=$(cut -d" " -f1 /proc/loadavg)"',
    'echo "CORES=$(nproc)"',
    'echo "MEM=$(free -m | awk \'/^Mem:/ {print $3" "$2}\')"',
    'echo "DISK=$(df -Pk /workspace 2>/dev/null | awk \'NR==2 {print $3" "$2}\')"'
  ].join('; ');
  const result = await withDeadline(
    sandbox.process.executeCommand(command, '/', undefined, 20), 30000, 'Reading sandbox resources');
  return { state: sandbox.state, resources: parseSandboxResources(result.result || result.stdout || '', SANDBOX_RESOURCES) };
}

// Idle auto-pause: periodically pause sandboxes whose conversation has
// no active run and has been idle past the threshold. Runs already pause
// on finish; this catches environments opened for file browsing etc.
// The query is only a candidate filter — pauseConversationSandbox
// re-checks run/tool activity inside the conversation lock, so a run
// starting after this query is never stopped by the sweep.
let idleTimer = null;
export function startIdleAutoPause() {
  if (idleTimer) return idleTimer;
  const minutes = Number(process.env.SANDBOX_IDLE_PAUSE_MINUTES ?? 10);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const sweep = async () => {
    try {
      const cutoff = new Date(Date.now() - minutes * 60000).toISOString();
      const rows = db.prepare(`SELECT c.id FROM conversations c
        WHERE c.daytona_sandbox_id IS NOT NULL AND c.updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = c.id
          AND r.status IN ('running', 'queued', 'paused', 'awaiting_approval'))`).all(cutoff);
      for (const row of rows) {
        const state = await pauseConversationSandbox(row.id).catch(() => null);
        if (state?.paused) console.warn('[Daytona] idle sandbox auto-paused', { conversationId: row.id, idleMinutes: minutes });
      }
    } catch (error) {
      console.warn('[Daytona] idle auto-pause sweep failed:', error?.message || error);
    }
  };
  idleTimer = setInterval(sweep, 5 * 60000);
  idleTimer.unref?.();
  return idleTimer;
}
