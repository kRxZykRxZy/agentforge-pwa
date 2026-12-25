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
