import { randomBytes } from 'node:crypto';
import { daytonaErrorStatus } from './daytona-auth.js';

// Sandbox naming / reuse for Agent and Persistent conversations.
//
// A conversation's sandbox is named `agentforge-<conversationId>`. The ID
// is only stored in the local DB after creation succeeds, so if creation
// (or a later setup step, or a Supabase snapshot restore) loses that link,
// the next attempt used to die with:
//   Sandbox with name agentforge-<uuid> already exists ...
// Instead: look the sandbox up by name/labels first and reuse it; if a
// create still races into a name conflict, look again and reuse; only if
// the existing sandbox is unusable (destroyed/error/…) or cannot be found
// do we create a replacement under a unique suffixed name.

const UNUSABLE_STATES = new Set([
  'destroyed', 'destroying', 'deleting', 'deleted',
  'error', 'build_failed', 'failed'
]);

export function sandboxBaseName(conversationId) {
  return `agentforge-${conversationId}`;
}

export function isSandboxNameConflict(error) {
  if (daytonaErrorStatus(error) === 409) return true;
  if (error?.name === 'DaytonaConflictError') return true;
  const message = String(error?.message || '');
  return /already exists/i.test(message) && /sandbox|name/i.test(message);
}

export function isUsableSandboxState(state) {
  return !UNUSABLE_STATES.has(String(state || '').toLowerCase());
}

// Does this sandbox belong to the conversation? Exact base name, a
// suffixed replacement name, or matching labels. A sandbox whose labels
// name a different conversation is never reused.
export function sandboxBelongsToConversation(sandbox, conversationId) {
  if (!sandbox) return false;
  const labelConversation = sandbox.labels?.conversation;
  if (labelConversation && String(labelConversation) !== String(conversationId)) return false;
  const base = sandboxBaseName(conversationId);
  const name = String(sandbox.name || '');
  if (name === base || name.startsWith(`${base}-`)) return true;
  return Boolean(labelConversation) && sandbox.labels?.app === 'agentforge';
}

function sandboxRank(sandbox) {
  // Prefer an already-started sandbox, then the most recently created.
  const started = String(sandbox.state || '').toLowerCase() === 'started' ? 1 : 0;
  const created = Date.parse(sandbox.createdAt || sandbox.created_at || '') || 0;
  return [started, created];
}

export function pickReusableSandbox(sandboxes, conversationId, excludeIds = []) {
  const excluded = new Set(excludeIds.filter(Boolean));
  const usable = (sandboxes || []).filter((sandbox) =>
    !excluded.has(sandbox.id)
    && sandboxBelongsToConversation(sandbox, conversationId) && isUsableSandboxState(sandbox.state));
  usable.sort((a, b) => {
    const [aStarted, aCreated] = sandboxRank(a);
    const [bStarted, bCreated] = sandboxRank(b);
    return bStarted - aStarted || bCreated - aCreated;
  });
  return usable[0] || null;
}

async function listConversationSandboxes(daytona, conversationId) {
  const base = sandboxBaseName(conversationId);
  const found = new Map();
  const queries = [
    { name: base },
    { labels: { app: 'agentforge', conversation: String(conversationId) } }
  ];
  for (const query of queries) {
    try {
      for await (const sandbox of daytona.list(query)) {
        if (sandbox?.id) found.set(sandbox.id, sandbox);
      }
    } catch {
      // A failed lookup must not block creation; the create-conflict path
      // below retries the lookup before falling back to a suffixed name.
    }
  }
  // Unfiltered: a same-name sandbox that must not be reused (other
  // conversation's labels, unusable state) still makes that name taken.
  return [...found.values()];
}

/**
 * Prepare a sandbox, replacing it whenever preparation fails because the
 * sandbox image has no /usr/bin/bash. Replacement must LOOP: several
 * bashless sandboxes from the old slim image can exist for one
 * conversation (base name + suffixed replacements), and the reuse lookup
 * may hand back another bashless one. Replacing only once therefore
 * failed again on the second bashless sandbox, burning one per retry.
 * Every broken sandbox ID is accumulated in `excludedIds` so it can
 * never be picked again within this call.
 *
 * `prepare(sandbox)` starts/prepares the sandbox (throws on failure).
 * `replace(broken, excludedIds)` returns the next sandbox to try.
 * Resolves to the sandbox that prepared successfully.
 */
export async function prepareSandboxReplacingBashless(sandbox, {
  prepare,
  replace,
  isMissingBash,
  maxReplacements = 6
} = {}) {
  const excludedIds = [];
  let current = sandbox;
  for (let replacements = 0; ; replacements += 1) {
    try {
      await prepare(current);
      return current;
    } catch (error) {
      if (!isMissingBash(error)) throw error;
      if (replacements >= maxReplacements) {
        throw new Error(
          `Could not prepare the Daytona workspace: /usr/bin/bash is still missing after replacing the sandbox ${replacements} time(s). ` +
          'The workspace image may not provide bash; check the Daytona sandbox image configuration. ' +
          `Original error: ${error?.message || error}`
        );
      }
      excludedIds.push(current.id);
      current = await replace(current, [...excludedIds]);
    }
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultSuffix = () => randomBytes(3).toString('hex');

// --- Idle auto-pause guard ----------------------------------------------
// A sandbox may only be paused when its conversation is truly idle: no
// queued/running run and no sandbox operation (shell command, file op,
// environment setup) in flight. The old sweeper/file-browse path checked
// run status in one query and paused later, so a run or tool starting in
// between got its sandbox stopped underneath it; persistent runs also
// paused between cycles while still active. The check now lives inside
// the pause itself (see pauseConversationSandbox) and this tracker makes
// in-flight operations visible to it. 'paused'/'awaiting_approval' runs
// do not block: pausing is exactly what a paused run wants, and an
// awaiting-approval sandbox resumes on approval.
export const SANDBOX_PAUSE_BLOCKING_RUN_STATUSES = ['queued', 'running'];

export function sandboxPauseBlockReason({ runStatuses = [], activeOperations = 0 } = {}) {
  if (runStatuses.some((status) => SANDBOX_PAUSE_BLOCKING_RUN_STATUSES.includes(status))) {
    return 'active_run';
  }
  if (activeOperations > 0) return 'active_tool';
  return null;
}

export function createSandboxActivityTracker() {
  const counts = new Map();
  const pausing = new Set();
  const pauseWaiters = new Map();

  return {
    // Returns an end() function, or null while a pause is in progress
    // (caller waits, then retries). Check + increment are synchronous so
    // a pause starting in the same tick either sees the operation or the
    // operation sees the pause — never neither.
    begin(conversationId) {
      if (!conversationId) return () => {};
      if (pausing.has(conversationId)) return null;
      counts.set(conversationId, (counts.get(conversationId) || 0) + 1);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        const next = (counts.get(conversationId) || 1) - 1;
        if (next <= 0) counts.delete(conversationId);
        else counts.set(conversationId, next);
      };
    },
    activeCount(conversationId) {
      return counts.get(conversationId) || 0;
    },
    isPausing(conversationId) {
      return pausing.has(conversationId);
    },
    // Atomically claim the pause slot when nothing is in flight. Returns
    // an end() function, or null when an operation is active or another
    // pause is already running.
    tryBeginPause(conversationId) {
      if (!conversationId) return () => {};
      if (pausing.has(conversationId) || (counts.get(conversationId) || 0) > 0) return null;
      pausing.add(conversationId);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        pausing.delete(conversationId);
        const waiters = pauseWaiters.get(conversationId) || [];
        pauseWaiters.delete(conversationId);
        for (const resolve of waiters) resolve();
      };
    },
    waitForPause(conversationId) {
      if (!conversationId || !pausing.has(conversationId)) return Promise.resolve();
      return new Promise((resolve) => {
        const waiters = pauseWaiters.get(conversationId) || [];
        waiters.push(resolve);
        pauseWaiters.set(conversationId, waiters);
      });
    }
  };
}

// --- Sandbox limit -------------------------------------------------------
// Hard cap on AgentForge sandboxes in total. Stopped, paused and archived
// sandboxes still exist (and still hold disk), so they count; only
// destroyed/deleted ones are gone. Creating past the cap is refused with
// a SandboxLimitError so the UI can ask the user to delete one first.
export const MAX_DAYTONA_SANDBOXES = 3;

export function sandboxLimitFromEnv(env = process.env) {
  const value = Number(env.DAYTONA_MAX_SANDBOXES ?? MAX_DAYTONA_SANDBOXES);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : MAX_DAYTONA_SANDBOXES;
}

const GONE_STATES = new Set(['destroyed', 'deleted']);

export function isCountedSandbox(sandbox) {
  if (!sandbox) return false;
  if (!String(sandbox.name || '').startsWith('agentforge-')) return false;
  return !GONE_STATES.has(String(sandbox.state || '').toLowerCase());
}

export function countedSandboxes(sandboxes) {
  return (sandboxes || []).filter(isCountedSandbox);
}

export class SandboxLimitError extends Error {
  constructor(count, max, environments = []) {
    super(
      `Sandbox limit reached: ${count}/${max} Daytona sandboxes already exist ` +
      '(stopped, paused and archived sandboxes count too). ' +
      'Delete one in Environments, then try again.'
    );
    this.name = 'SandboxLimitError';
    this.code = 'SANDBOX_LIMIT_REACHED';
    this.statusCode = 409;
    this.count = count;
    this.max = max;
    this.environments = environments;
  }
}

export function assertSandboxLimit(sandboxes, max = MAX_DAYTONA_SANDBOXES) {
  const counted = countedSandboxes(sandboxes);
  if (counted.length >= max) {
    throw new SandboxLimitError(counted.length, max, counted.map((sandbox) => ({
      id: sandbox.id, name: sandbox.name, state: sandbox.state || 'unknown'
    })));
  }
  return { count: counted.length, max, remaining: max - counted.length, atLimit: false };
}

export function sandboxLimitInfo(sandboxes, max = MAX_DAYTONA_SANDBOXES) {
  const count = countedSandboxes(sandboxes).length;
  return { count, max, remaining: Math.max(0, max - count), atLimit: count >= max };
}

// Delete a sandbox whatever state it is in. Started sandboxes are stopped
// first (Daytona can refuse to delete a running sandbox), already-gone
// sandboxes are success, and a delete that times out while destroying is
// verified by re-reading state instead of reported as a failure — the old
// code surfaced that timeout as an error and the sandbox stayed listed,
// so Delete looked broken.
export async function deleteSandboxCompletely(sandbox, {
  stopTimeoutSeconds = 120,
  deleteTimeoutSeconds = 180,
  refresh = null
} = {}) {
  const state = () => String(sandbox.state || '').toLowerCase();
  if (GONE_STATES.has(state())) return { deleted: true, alreadyGone: true };
  if (state() === 'started' && typeof sandbox.stop === 'function') {
    await sandbox.stop(stopTimeoutSeconds).catch(() => undefined);
    await Promise.resolve().then(() => sandbox.refreshData?.()).catch(() => undefined);
  }
  try {
    await sandbox.delete(deleteTimeoutSeconds, true);
    return { deleted: true, alreadyGone: false };
  } catch (error) {
    if (daytonaErrorStatus(error) === 404) return { deleted: true, alreadyGone: true };
    // Verify before failing: deletion may have been accepted and the
    // sandbox may already be destroying/destroyed.
    if (!refresh) throw error;
    const current = await refresh().catch(() => null);
    const currentState = String(current?.state || '').toLowerCase();
    if (!current || GONE_STATES.has(currentState) || ['destroying', 'deleting'].includes(currentState)) {
      return { deleted: true, alreadyGone: !current, destroying: ['destroying', 'deleting'].includes(currentState) };
    }
    throw error;
  }
}

/**
 * Return the conversation's existing sandbox, or create one.
 * `createParams(name)` builds the Daytona create payload for a given name.
 * Resolves to { sandbox, reused, name }.
 */
export async function getOrCreateConversationSandbox(daytona, conversationId, createParams, {
  sleep = defaultSleep,
  suffix = defaultSuffix,
  lookupAttempts = 3,
  maxCreateAttempts = 4,
  excludeIds = [],
  beforeCreate = null
} = {}) {
  const base = sandboxBaseName(conversationId);

  const existing = await listConversationSandboxes(daytona, conversationId);
  const reusable = pickReusableSandbox(existing, conversationId, excludeIds);
  if (reusable) return { sandbox: reusable, reused: true, name: reusable.name || base };

  // Names already taken by unusable sandboxes cannot be created again.
  const takenNames = new Set(existing
    .map((sandbox) => String(sandbox.name || ''))
    .filter((name) => name === base || name.startsWith(`${base}-`)));
  let lastConflict = null;

  for (let attempt = 0; attempt < maxCreateAttempts; attempt += 1) {
    const name = attempt === 0 && !takenNames.has(base)
      ? base
      : `${base}-${suffix()}`;
    if (takenNames.has(name)) continue;
    // Limit gate runs only when actually creating (reuse above is free),
    // and before every attempt so a conflict retry cannot slip past it.
    if (beforeCreate) await beforeCreate();
    try {
      const sandbox = await daytona.create(createParams(name), { timeout: 600 });
      return { sandbox, reused: false, name };
    } catch (error) {
      if (!isSandboxNameConflict(error)) throw error;
      lastConflict = error;
      takenNames.add(name);
      // Someone (an earlier attempt, a concurrent run, a restored DB)
      // already created it. Find and reuse it; listing can lag creation,
      // so retry the lookup a few times before using a suffixed name.
      for (let lookup = 0; lookup < lookupAttempts; lookup += 1) {
        const found = pickReusableSandbox(
          await listConversationSandboxes(daytona, conversationId), conversationId, excludeIds);
        if (found) return { sandbox: found, reused: true, name: found.name || name };
        if (lookup < lookupAttempts - 1) await sleep(1000 * (lookup + 1));
      }
    }
  }
  throw lastConflict || new Error(`Could not create a Daytona sandbox for conversation ${conversationId}.`);
}

// --- Shell session recovery ---------------------------------------------
// Sessions do not survive every sandbox pause/restart/toolbox recycle, so
// a cached or DB-stored session ID can be stale: executeSessionCommand
// then fails with "session not found" (shell_exec). Always verify/create
// the session before executing, and on a not-found error clear the stale
// ID, recreate the session and retry the command exactly once.

export function isSessionNotFoundError(error) {
  const status = daytonaErrorStatus(error);
  const text = [
    error?.message, error?.result,
    error?.response?.data?.message, error?.response?.data?.error,
    error?.data?.message, error?.cause?.message
  ].filter(Boolean).join(' ');
  if (/session[^.]{0,40}(not found|does not exist|no such)/i.test(text)) return true;
  if (/no such session|unknown session/i.test(text)) return true;
  // A 404 from a session endpoint is a missing session, not a missing sandbox.
  return status === 404 && /session/i.test(text);
}

function isSessionAlreadyExistsError(error) {
  const text = String(error?.message || '');
  return /session[^.]{0,40}already exists/i.test(text) || daytonaErrorStatus(error) === 409;
}

/** Verify the session exists, creating it first if it does not. */
export async function ensureShellSession(processApi, sessionId) {
  try {
    await processApi.getSession(sessionId);
    return { id: sessionId, created: false };
  } catch (error) {
    if (!isSessionNotFoundError(error) && daytonaErrorStatus(error) !== 404) throw error;
  }
  try {
    await processApi.createSession(sessionId);
    return { id: sessionId, created: true };
  } catch (error) {
    if (isSessionAlreadyExistsError(error)) return { id: sessionId, created: false };
    throw error;
  }
}

/**
 * Execute a session command, recreating a stale session and retrying once
 * on "session not found". `onStaleSession(oldId)` runs before recreation
 * (clear the stored ID); `onSessionReady(session)` after (persist it).
 * `initCommand` re-establishes cwd/env in the fresh session.
 */
export async function executeSessionCommandWithRecovery(environment, command, seconds, {
  initCommand = null,
  onStaleSession = null,
  onSessionReady = null,
  hardDeadlineMs = null,
  signal = null,
  onWedgedSession = null
} = {}) {
  const processApi = environment.sandbox.process;
  const deadlineMs = hardDeadlineMs || (seconds + 20) * 1000;
  const runOnce = async (sessionId) => {
    const execute = Promise.resolve()
      .then(() => processApi.executeSessionCommand(sessionId, { command }, seconds));
    if (!signal) return withDeadline(execute, deadlineMs, 'Shell command');
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Command cancelled.');
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Command cancelled.'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await withDeadline(Promise.race([execute, aborted]), deadlineMs, 'Shell command');
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
  try {
    return await runOnce(environment.session.id);
  } catch (error) {
    if (isSessionNotFoundError(error)) {
      const staleId = environment.session.id;
      onStaleSession?.(staleId);
      environment.session = null;
      const session = await withDeadline(
        ensureShellSession(processApi, staleId), 30000, 'Recreating shell session');
      environment.session = { id: session.id };
      if (initCommand) {
        await withDeadline(
          processApi.executeSessionCommand(session.id, { command: initCommand }, 60),
          70000, 'Initialising shell session');
      }
      onSessionReady?.(environment.session);
      return runOnce(session.id);
    }
    if (isCommandTimeoutError(error) || signal?.aborted) {
      // The process may still be running inside the session and would
      // block every later command. Kill/replace the session now; do
      // NOT retry the command (it may have side effects / be a server).
      const wedgedId = environment.session?.id || null;
      onWedgedSession?.(wedgedId, error);
      try {
        await recoverWedgedSession(environment, { initCommand, onSessionReady });
        error.sessionRecovered = true;
      } catch (recoveryError) {
        error.sessionRecovered = false;
        error.recoveryError = recoveryError?.message || String(recoveryError);
      }
    }
    throw error;
  }
}

// --- Wedged shell recovery ----------------------------------------------
// A command that times out (or is aborted) may keep running inside the
// single shared shell session: the SDK timeout only stops waiting for
// it. Every later command then queues behind that process and also
// times out, even though nothing useful is running — the shell looks
// wedged. Recovery: hard client-side deadline on every execute, and on
// timeout/abort delete the old session (bounded) and continue on a
// brand-new unique session ID, so a delete that itself hangs cannot
// block the next command.

export class DaytonaDeadlineError extends Error {
  constructor(label, ms) {
    super(`${label} timed out after ${Math.round(ms / 1000)}s`);
    this.name = 'DaytonaDeadlineError';
    this.code = 'DAYTONA_DEADLINE';
  }
}

export function isDeadlineError(error) {
  return error?.code === 'DAYTONA_DEADLINE' || error?.name === 'DaytonaDeadlineError';
}

export function isCommandTimeoutError(error) {
  return isDeadlineError(error) || /timeout|timed out/i.test(String(error?.message || ''));
}

/** Race a promise against a hard deadline; late settlement is ignored. */
export function withDeadline(promise, ms, label = 'Daytona operation') {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DaytonaDeadlineError(label, ms)), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), deadline])
    .finally(() => clearTimeout(timer));
}

const commandQueues = new WeakMap();

/**
 * Serialize commands on one environment's shell session. A Daytona
 * session is a single shell: parallel executeSessionCommand calls
 * queue inside it and each burns its own timeout waiting. FIFO here
 * means only the running command's timeout clock matters.
 */
export function enqueueSessionCommand(environment, task) {
  const previous = commandQueues.get(environment) || Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  commandQueues.set(environment, current);
  current.catch(() => undefined).finally(() => {
    if (commandQueues.get(environment) === current) commandQueues.delete(environment);
  });
  return current;
}

/**
 * Kill/replace a wedged session. Delete is best-effort and bounded;
 * the replacement always uses a fresh unique ID so it works even if
 * the old session/process is still hanging around.
 */
export async function recoverWedgedSession(environment, {
  initCommand = null,
  onSessionReady = null,
  deleteTimeoutMs = 10000,
  createTimeoutMs = 30000,
  suffix = defaultSuffix
} = {}) {
  const processApi = environment.sandbox.process;
  const oldId = environment.session?.id || null;
  environment.session = null;
  if (oldId && typeof processApi.deleteSession === 'function') {
    await withDeadline(
      Promise.resolve().then(() => processApi.deleteSession(oldId)),
      deleteTimeoutMs, 'Deleting wedged shell session'
    ).catch(() => undefined);
  }
  const newId = `agentforge-shell-${suffix()}`;
  const session = await withDeadline(
    ensureShellSession(processApi, newId), createTimeoutMs, 'Creating replacement shell session');
  environment.session = { id: session.id };
  if (initCommand) {
    await withDeadline(
      processApi.executeSessionCommand(session.id, { command: initCommand }, 60),
      70000, 'Initialising replacement shell session');
  }
  onSessionReady?.(environment.session);
  return environment.session;
}

export function isContainerIpError(error) {
  const text = [
    error?.message, error?.result,
    error?.artifacts?.stdout, error?.artifacts?.stderr,
    error?.response?.data?.message, error?.response?.data?.error,
    error?.data?.message, error?.cause?.message,
    typeof error === 'string' ? error : ''
  ].filter(Boolean).join(' ');
  return /failed to resolve container ip|resolve container ip|container ip.*(not found|unavailable|failed)|no ip address.*container/i.test(text);
}
