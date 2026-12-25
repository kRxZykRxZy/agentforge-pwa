import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkspaceImage,
  isMissingBashError,
  WORKSPACE_IMAGE_REF,
  WORKSPACE_SETUP_COMMAND
} from '../server/daytona-image.js';
import { getOrCreateConversationSandbox, sandboxBaseName } from '../server/daytona-sandbox.js';

test('workspace image is the prebuilt full node image, no apt build', () => {
  assert.equal(WORKSPACE_IMAGE_REF, 'node:22-bookworm');
  assert.ok(!WORKSPACE_IMAGE_REF.includes('slim'));
  // Plain registry reference: Daytona snapshots it directly, no
  // declarative Dockerfile / apt-get build step that can fail.
  assert.equal(buildWorkspaceImage(), 'node:22-bookworm');
});

test('runtime setup repairs /usr/bin/bash path and installs only if missing', () => {
  assert.match(WORKSPACE_SETUP_COMMAND, /\[ ! -x \/usr\/bin\/bash \]/);
  assert.match(WORKSPACE_SETUP_COMMAND, /command -v git/);
});

test('detects the missing-bash toolbox error', () => {
  assert.equal(isMissingBashError(new Error('fork/exec /usr/bin/bash: no such file or directory')), true);
  assert.equal(isMissingBashError('Could not prepare the Daytona workspace: fork/exec /usr/bin/bash: no such file or directory'), true);
  assert.equal(isMissingBashError(new Error('fork/exec /usr/bin/python3: no such file or directory')), false);
  assert.equal(isMissingBashError(new Error('quota exceeded')), false);
});

test('bashless sandbox is excluded and replaced with a suffixed sandbox', async () => {
  const conversationId = '135ef981-5463-457c-a67e-114e52a2556f';
  const base = sandboxBaseName(conversationId);
  const broken = {
    id: 'sb-broken', name: base, state: 'started',
    labels: { app: 'agentforge', conversation: conversationId }
  };
  const created = [];
  const daytona = {
    list(query) {
      const items = query?.name
        ? [broken].filter((s) => s.name === query.name)
        : [broken];
      return (async function* () { yield* items; })();
    },
    async create(params) {
      created.push(params);
      return { id: 'sb-new', name: params.name, state: 'started' };
    }
  };
  const result = await getOrCreateConversationSandbox(
    daytona, conversationId, (name) => ({ name }),
    { sleep: async () => {}, suffix: () => 'beef01', excludeIds: ['sb-broken'] }
  );
  assert.equal(result.reused, false);
  assert.equal(result.sandbox.id, 'sb-new');
  assert.equal(result.name, `${base}-beef01`);
  assert.equal(created.length, 1);
});

test('replacement loops past several bashless sandboxes, excluding each', async () => {
  const { prepareSandboxReplacingBashless } = await import('../server/daytona-sandbox.js');
  const bashless = new Set(['sb-1', 'sb-2', 'sb-3']);
  const excludedSeen = [];
  const result = await prepareSandboxReplacingBashless({ id: 'sb-1' }, {
    isMissingBash: (e) => isMissingBashError(e),
    prepare: async (sb) => {
      if (bashless.has(sb.id)) throw new Error('fork/exec /usr/bin/bash: no such file or directory');
    },
    replace: async (broken, excludeIds) => {
      excludedSeen.push([...excludeIds]);
      const next = ['sb-2', 'sb-3', 'sb-good'].find((id) => !excludeIds.includes(id));
      return { id: next };
    }
  });
  assert.equal(result.id, 'sb-good');
  assert.deepEqual(excludedSeen, [['sb-1'], ['sb-1', 'sb-2'], ['sb-1', 'sb-2', 'sb-3']]);
});

test('replacement gives up after the cap and propagates non-bash errors', async () => {
  const { prepareSandboxReplacingBashless } = await import('../server/daytona-sandbox.js');
  let n = 0;
  await assert.rejects(
    prepareSandboxReplacingBashless({ id: 'sb-0' }, {
      isMissingBash: (e) => isMissingBashError(e),
      maxReplacements: 2,
      prepare: async () => { throw new Error('fork/exec /usr/bin/bash: no such file or directory'); },
      replace: async () => ({ id: `sb-${++n}` })
    }),
    /still missing after replacing the sandbox 2 time/
  );
  await assert.rejects(
    prepareSandboxReplacingBashless({ id: 'sb-0' }, {
      isMissingBash: (e) => isMissingBashError(e),
      prepare: async () => { throw new Error('quota exceeded'); },
      replace: async () => { throw new Error('must not replace'); }
    }),
    /quota exceeded/
  );
});

test('setup creates /workspace and log detail is redacted', async () => {
  const { safeDaytonaDetail } = await import('../server/daytona-image.js');
  assert.ok(WORKSPACE_SETUP_COMMAND.startsWith('mkdir -p /workspace'));
  const detail = safeDaytonaDetail('Bearer secrettoken123 https://x.test/?token=abc123 sk-1234567890abcdef');
  assert.ok(!detail.includes('secrettoken123'));
  assert.ok(!detail.includes('abc123'));
  assert.ok(!detail.includes('sk-1234567890abcdef'));
});
