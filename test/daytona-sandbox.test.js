import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getOrCreateConversationSandbox,
  isSandboxNameConflict,
  pickReusableSandbox,
  sandboxBaseName
} from '../server/daytona-sandbox.js';

const CONVERSATION = '135ef981-5463-457c-a67e-114e52a2556f';
const BASE = sandboxBaseName(CONVERSATION);
const noSleep = async () => {};
const params = (name) => ({ name });

function mockDaytona({ existing = [], createImpl } = {}) {
  const calls = { list: [], create: [] };
  let sandboxes = [...existing];
  return {
    calls,
    setSandboxes(next) { sandboxes = [...next]; },
    list(query) {
      calls.list.push(query);
      const items = sandboxes.filter((sandbox) => {
        if (query?.name) return sandbox.name === query.name;
        if (query?.labels) {
          return Object.entries(query.labels).every(([key, value]) => sandbox.labels?.[key] === value);
        }
        return true;
      });
      return (async function* () { yield* items; })();
    },
    async create(createParams, options) {
      calls.create.push({ params: createParams, options });
      if (createImpl) return createImpl(createParams, sandboxes, this);
      const sandbox = { id: `id-${createParams.name}`, name: createParams.name, state: 'started' };
      sandboxes.push(sandbox);
      return sandbox;
    }
  };
}

const conflict = () => Object.assign(
  new Error(`Sandbox with name ${BASE} already exists in persistent or agent`),
  { statusCode: 409 }
);

test('classifies sandbox name conflicts', () => {
  assert.equal(isSandboxNameConflict(conflict()), true);
  assert.equal(isSandboxNameConflict({ name: 'DaytonaConflictError' }), true);
  assert.equal(isSandboxNameConflict(new Error('Sandbox with name x already exists')), true);
  assert.equal(isSandboxNameConflict(Object.assign(new Error('nope'), { statusCode: 500 })), false);
});

test('reuses existing sandbox by name instead of creating (agent + persistent path)', async () => {
  const existing = { id: 'sb-1', name: BASE, state: 'stopped', labels: { app: 'agentforge', conversation: CONVERSATION } };
  const daytona = mockDaytona({ existing: [existing] });
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, { sleep: noSleep });
  assert.equal(result.reused, true);
  assert.equal(result.sandbox.id, 'sb-1');
  assert.equal(daytona.calls.create.length, 0);
});

test('reuses suffixed replacement found by labels', async () => {
  const existing = { id: 'sb-2', name: `${BASE}-a1b2c3`, state: 'started', labels: { app: 'agentforge', conversation: CONVERSATION } };
  const daytona = mockDaytona({ existing: [existing] });
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, { sleep: noSleep });
  assert.equal(result.reused, true);
  assert.equal(result.sandbox.id, 'sb-2');
});

test('never reuses a sandbox labelled for another conversation', async () => {
  const other = { id: 'sb-3', name: BASE, state: 'started', labels: { app: 'agentforge', conversation: 'someone-else' } };
  assert.equal(pickReusableSandbox([other], CONVERSATION), null);
  const daytona = mockDaytona({ existing: [other] });
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, {
    sleep: noSleep, suffix: () => 'ffffff'
  });
  assert.equal(result.reused, false);
  assert.equal(result.name, `${BASE}-ffffff`);
});

test('create conflict then lookup reuses the sandbox that already exists', async () => {
  const existing = { id: 'sb-4', name: BASE, state: 'started', labels: { app: 'agentforge', conversation: CONVERSATION } };
  let listed = 0;
  const daytona = mockDaytona({
    existing: [],
    createImpl: () => { daytona.setSandboxes([existing]); throw conflict(); }
  });
  const originalList = daytona.list.bind(daytona);
  daytona.list = (query) => { listed += 1; return originalList(query); };
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, { sleep: noSleep });
  assert.equal(result.reused, true);
  assert.equal(result.sandbox.id, 'sb-4');
  assert.equal(daytona.calls.create.length, 1);
  assert.ok(listed > 2);
});

test('unusable existing sandbox gets a unique suffixed replacement', async () => {
  const dead = { id: 'sb-5', name: BASE, state: 'error', labels: { app: 'agentforge', conversation: CONVERSATION } };
  const daytona = mockDaytona({ existing: [dead] });
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, {
    sleep: noSleep, suffix: () => 'abc123'
  });
  assert.equal(result.reused, false);
  assert.equal(result.name, `${BASE}-abc123`);
  assert.equal(daytona.calls.create[0].params.name, `${BASE}-abc123`);
});

test('conflict with no findable sandbox retries with unique suffix', async () => {
  const daytona = mockDaytona({
    existing: [],
    createImpl: (createParams) => {
      if (createParams.name === BASE) throw conflict();
      return { id: 'sb-6', name: createParams.name, state: 'started' };
    }
  });
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, {
    sleep: noSleep, suffix: () => '123abc'
  });
  assert.equal(result.reused, false);
  assert.equal(result.name, `${BASE}-123abc`);
  assert.equal(daytona.calls.create.length, 2);
});

test('non-conflict create errors propagate without suffix retry', async () => {
  const daytona = mockDaytona({
    existing: [],
    createImpl: () => { throw Object.assign(new Error('quota'), { statusCode: 403 }); }
  });
  await assert.rejects(
    getOrCreateConversationSandbox(daytona, CONVERSATION, params, { sleep: noSleep }),
    /quota/
  );
  assert.equal(daytona.calls.create.length, 1);
});

test('creates with the base name when nothing exists', async () => {
  const daytona = mockDaytona();
  const result = await getOrCreateConversationSandbox(daytona, CONVERSATION, params, { sleep: noSleep });
  assert.equal(result.reused, false);
  assert.equal(result.name, BASE);
});

test('ensureShellSession creates a missing session before execute', async () => {
  const { ensureShellSession } = await import('../server/daytona-sandbox.js');
  const calls = [];
  const processApi = {
    async getSession(id) { calls.push(['get', id]); throw new Error('session not found'); },
    async createSession(id) { calls.push(['create', id]); }
  };
  assert.deepEqual(await ensureShellSession(processApi, 'agentforge-shell'), { id: 'agentforge-shell', created: true });
  assert.deepEqual(calls, [['get', 'agentforge-shell'], ['create', 'agentforge-shell']]);
  const existing = {
    async getSession() {},
    async createSession() { throw new Error('must not create'); }
  };
  assert.deepEqual(await ensureShellSession(existing, 's1'), { id: 's1', created: false });
});

test('execute recreates a stale session, clears stale ID and retries once', async () => {
  const { executeSessionCommandWithRecovery } = await import('../server/daytona-sandbox.js');
  let exists = false;
  const events = [];
  const environment = {
    sandbox: { id: 'sb-1', process: {
      async getSession() { if (!exists) throw new Error('session not found'); },
      async createSession(id) { events.push(['create', id]); exists = true; },
      async executeSessionCommand(id, { command }) {
        events.push(['exec', id, command]);
        if (!exists) throw new Error('shell_exec: session not found');
        return { exitCode: 0, stdout: 'ok' };
      }
    } },
    session: { id: 'agentforge-shell' }
  };
  const result = await executeSessionCommandWithRecovery(environment, 'echo hi', 60, {
    initCommand: 'cd /workspace',
    onStaleSession: (id) => events.push(['clear-stale', id]),
    onSessionReady: (session) => events.push(['persist', session.id])
  });
  assert.equal(result.stdout, 'ok');
  assert.deepEqual(events, [
    ['exec', 'agentforge-shell', 'echo hi'],
    ['clear-stale', 'agentforge-shell'],
    ['create', 'agentforge-shell'],
    ['exec', 'agentforge-shell', 'cd /workspace'],
    ['persist', 'agentforge-shell'],
    ['exec', 'agentforge-shell', 'echo hi']
  ]);
});

test('execute does not retry non-session errors', async () => {
  const { executeSessionCommandWithRecovery, isSessionNotFoundError } = await import('../server/daytona-sandbox.js');
  assert.equal(isSessionNotFoundError(new Error('session not found')), true);
  assert.equal(isSessionNotFoundError(new Error('sandbox not found')), false);
  let attempts = 0;
  const environment = {
    sandbox: { process: {
      async executeSessionCommand() { attempts += 1; throw new Error('quota exceeded'); }
    } },
    session: { id: 's1' }
  };
  await assert.rejects(executeSessionCommandWithRecovery(environment, 'echo hi', 60), /quota exceeded/);
  assert.equal(attempts, 1);
});

test('wedged command times out, session is killed/recreated, next command works', async () => {
  const { executeSessionCommandWithRecovery } = await import('../server/daytona-sandbox.js');
  const calls = [];
  const environment = {
    sandbox: { id: 'sb-1', process: {
      async getSession() {},
      async createSession(id) { calls.push(['create', id]); },
      async deleteSession(id) { calls.push(['delete', id]); },
      async executeSessionCommand(id, { command }) {
        calls.push(['exec', id, command]);
        if (command === 'npm start') return new Promise(() => {}); // foreground server, never returns
        return { exitCode: 0, stdout: 'ok' };
      }
    } },
    session: { id: 'agentforge-shell' }
  };
  await assert.rejects(
    executeSessionCommandWithRecovery(environment, 'npm start', 1, {
      initCommand: 'cd /workspace', hardDeadlineMs: 50
    }),
    (error) => /timed out/i.test(error.message) && error.sessionRecovered === true
  );
  assert.notEqual(environment.session.id, 'agentforge-shell');
  assert.ok(calls.some(([kind, id]) => kind === 'delete' && id === 'agentforge-shell'));
  const next = await executeSessionCommandWithRecovery(environment, 'echo hi', 5, { hardDeadlineMs: 1000 });
  assert.equal(next.stdout, 'ok');
});

test('abort kills and recreates the session instead of leaving it wedged', async () => {
  const { executeSessionCommandWithRecovery } = await import('../server/daytona-sandbox.js');
  const controller = new AbortController();
  const environment = {
    sandbox: { process: {
      async getSession() {},
      async createSession() {},
      async deleteSession() {},
      async executeSessionCommand(id, { command }) {
        if (command === 'sleep 999') return new Promise(() => {});
        return { exitCode: 0, stdout: 'ok' };
      }
    } },
    session: { id: 'agentforge-shell' }
  };
  const pending = executeSessionCommandWithRecovery(environment, 'sleep 999', 60, {
    signal: controller.signal, hardDeadlineMs: 5000
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error) => error.sessionRecovered === true);
  assert.notEqual(environment.session.id, 'agentforge-shell');
});

test('session commands are serialized FIFO on one environment', async () => {
  const { enqueueSessionCommand } = await import('../server/daytona-sandbox.js');
  const environment = {};
  const order = [];
  const slow = enqueueSessionCommand(environment, async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    order.push('slow');
  });
  const fast = enqueueSessionCommand(environment, async () => { order.push('fast'); });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ['slow', 'fast']);
});

test('container IP errors are detected for restart/replace recovery', async () => {
  const { isContainerIpError } = await import('../server/daytona-sandbox.js');
  assert.equal(isContainerIpError(new Error('failed to resolve container IP')), true);
  assert.equal(isContainerIpError(new Error('Failed to resolve container IP for sandbox')), true);
  assert.equal(isContainerIpError(new Error('session not found')), false);
  assert.equal(isContainerIpError(new Error('quota exceeded')), false);
});

test('sandbox limit counts stopped/paused/archived, ignores destroyed and foreign', async () => {
  const { assertSandboxLimit, sandboxLimitInfo, SandboxLimitError } = await import('../server/daytona-sandbox.js');
  const list = [
    { id: '1', name: 'agentforge-a', state: 'started' },
    { id: '2', name: 'agentforge-b', state: 'stopped' },
    { id: '3', name: 'agentforge-c', state: 'paused' },
    { id: '4', name: 'agentforge-d', state: 'archived' },
    { id: '5', name: 'agentforge-e', state: 'destroyed' },
    { id: '6', name: 'other-app', state: 'started' }
  ];
  assert.deepEqual(sandboxLimitInfo(list, 3), { count: 4, max: 3, remaining: 0, atLimit: true });
  assert.throws(() => assertSandboxLimit(list, 3), (error) =>
    error instanceof SandboxLimitError && error.code === 'SANDBOX_LIMIT_REACHED'
    && error.count === 4 && /Delete one in Environments/.test(error.message));
  assert.deepEqual(assertSandboxLimit(list.slice(0, 2), 3), { count: 2, max: 3, remaining: 1, atLimit: false });
});

test('beforeCreate limit gate blocks creation but not reuse', async () => {
  const { SandboxLimitError } = await import('../server/daytona-sandbox.js');
  const gate = async () => { throw new SandboxLimitError(3, 3, []); };
  const empty = mockDaytona({ existing: [] });
  await assert.rejects(
    getOrCreateConversationSandbox(empty, CONVERSATION, params, { sleep: noSleep, beforeCreate: gate }),
    (error) => error.code === 'SANDBOX_LIMIT_REACHED');
  assert.equal(empty.calls.create.length, 0);
  const existing = { id: 'sb-1', name: BASE, state: 'archived', labels: { app: 'agentforge', conversation: CONVERSATION } };
  const withExisting = mockDaytona({ existing: [existing] });
  const reused = await getOrCreateConversationSandbox(withExisting, CONVERSATION, params, { sleep: noSleep, beforeCreate: gate });
  assert.equal(reused.reused, true);
});

test('deleteSandboxCompletely stops started, tolerates gone and destroying', async () => {
  const { deleteSandboxCompletely } = await import('../server/daytona-sandbox.js');
  const calls = [];
  const started = {
    id: 's1', name: 'agentforge-a', state: 'started',
    async stop() { calls.push('stop'); this.state = 'stopped'; },
    async refreshData() {},
    async delete() { calls.push('delete'); this.state = 'destroyed'; }
  };
  assert.deepEqual(await deleteSandboxCompletely(started), { deleted: true, alreadyGone: false });
  assert.deepEqual(calls, ['stop', 'delete']);

  const gone = { id: 's2', name: 'agentforge-b', state: 'destroyed', async delete() { throw new Error('should not call'); } };
  assert.deepEqual(await deleteSandboxCompletely(gone), { deleted: true, alreadyGone: true });

  const timeout = {
    id: 's3', name: 'agentforge-c', state: 'paused',
    async delete() { throw new Error('delete timed out'); }
  };
  const result = await deleteSandboxCompletely(timeout, {
    refresh: async () => ({ id: 's3', state: 'destroying' })
  });
  assert.equal(result.deleted, true);
  assert.equal(result.destroying, true);

  const notFound = {
    id: 's4', name: 'agentforge-d', state: 'archived',
    async delete() { throw Object.assign(new Error('not found'), { statusCode: 404 }); }
  };
  assert.deepEqual(await deleteSandboxCompletely(notFound), { deleted: true, alreadyGone: true });

  const realFailure = {
    id: 's5', name: 'agentforge-e', state: 'stopped',
    async delete() { throw new Error('permission denied'); }
  };
  await assert.rejects(
    deleteSandboxCompletely(realFailure, { refresh: async () => ({ id: 's5', state: 'stopped' }) }),
    /permission denied/);
});

test('idle auto-pause is blocked by an active run or tool, allowed when idle', async () => {
  const { sandboxPauseBlockReason, createSandboxActivityTracker } =
    await import('../server/daytona-sandbox.js');

  // Active persistent/agent run: never pause, whatever else is true.
  assert.equal(sandboxPauseBlockReason({ runStatuses: ['running'] }), 'active_run');
  assert.equal(sandboxPauseBlockReason({ runStatuses: ['queued'] }), 'active_run');
  assert.equal(
    sandboxPauseBlockReason({ runStatuses: ['completed', 'running'], activeOperations: 2 }),
    'active_run');
  // Tool in flight with no run row yet (file browse, setup): blocked.
  assert.equal(sandboxPauseBlockReason({ runStatuses: [], activeOperations: 1 }), 'active_tool');
  // Truly idle, finished, user-paused and awaiting-approval: pausable.
  assert.equal(sandboxPauseBlockReason({ runStatuses: [] }), null);
  assert.equal(sandboxPauseBlockReason({ runStatuses: ['completed', 'failed'] }), null);
  assert.equal(sandboxPauseBlockReason({ runStatuses: ['paused'] }), null);
  assert.equal(sandboxPauseBlockReason({ runStatuses: ['awaiting_approval'] }), null);

  const tracker = createSandboxActivityTracker();
  const endTool = tracker.begin('conv-1');
  assert.equal(tracker.activeCount('conv-1'), 1);
  // Pause cannot claim the slot while a tool is in flight.
  assert.equal(tracker.tryBeginPause('conv-1'), null);
  endTool();
  endTool(); // idempotent
  assert.equal(tracker.activeCount('conv-1'), 0);

  const endPause = tracker.tryBeginPause('conv-1');
  assert.equal(typeof endPause, 'function');
  // A tool starting during the pause waits instead of running on a
  // sandbox that is being stopped; a second pause is refused too.
  assert.equal(tracker.begin('conv-1'), null);
  assert.equal(tracker.tryBeginPause('conv-1'), null);
  let woke = false;
  const waiting = tracker.waitForPause('conv-1').then(() => { woke = true; });
  await Promise.resolve();
  assert.equal(woke, false);
  endPause();
  await waiting;
  assert.equal(woke, true);
  const endTool2 = tracker.begin('conv-1');
  assert.equal(tracker.activeCount('conv-1'), 1);
  endTool2();

  // Other conversations are unaffected.
  const endOther = tracker.begin('conv-2');
  assert.equal(tracker.activeCount('conv-1'), 0);
  assert.equal(typeof tracker.tryBeginPause('conv-1'), 'function');
  endOther();
});
