import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentforge-budget-')), 'test.sqlite');
process.env.SUPABASE_STATE_ENDPOINT = '';
process.env.AGENTFORGE_INTERNAL_KEY = '';

const budget = await import('../server/subrequest-budget.js');
const { freeInferenceClientHeaders } = await import('../server/freeinference-keys.js');
const { readWorkspaceFile, writeWorkspaceFile } = await import('../server/daytona.js');

test('subrequest budget counts per invocation context and yields at limit', async () => {
  globalThis.__AGENTFORGE_WORKER__ = true;
  try {
    await budget.withSubrequestBudget(async () => {
      assert.equal(budget.subrequestsUsed(), 0);
      budget.noteSubrequest();
      budget.noteSubrequest();
      assert.equal(budget.subrequestsUsed(), 2);
      budget.assertSubrequestBudget({ AGENTFORGE_SUBREQUEST_LIMIT: '5' });
      budget.noteSubrequest(); budget.noteSubrequest(); budget.noteSubrequest();
      assert.throws(
        () => budget.assertSubrequestBudget({ AGENTFORGE_SUBREQUEST_LIMIT: '5' }),
        (error) => budget.isSegmentYield(error) && error.used === 5 && error.limit === 5
      );
      // Disabled limit never yields (paid plan).
      budget.assertSubrequestBudget({ AGENTFORGE_SUBREQUEST_LIMIT: '0' });
    });
    // Fresh invocation context starts at zero.
    await budget.withSubrequestBudget(async () => {
      assert.equal(budget.subrequestsUsed(), 0);
    });
    assert.equal(budget.subrequestSegmentLimit({}), 30);
  } finally {
    delete globalThis.__AGENTFORGE_WORKER__;
  }
  // Node host (no worker flag): never yields.
  await budget.withSubrequestBudget(async () => {
    for (let i = 0; i < 100; i++) budget.noteSubrequest();
    budget.assertSubrequestBudget({});
  });
});

test('fetch counting wrapper charges the current context once', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response('ok'); };
  try {
    assert.equal(budget.installSubrequestCounting(), true);
    assert.equal(budget.installSubrequestCounting(), false);
    await budget.withSubrequestBudget(async () => {
      await fetch('https://example.invalid/');
      await fetch('https://example.invalid/');
      assert.equal(budget.subrequestsUsed(), 2);
    });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    delete globalThis.__AGENTFORGE_FETCH_COUNTED__;
    delete globalThis.__AGENTFORGE_WORKER__;
  }
});

test('FreeInference requests identify as an OpenCode/OpenClaw-style client', () => {
  const headers = freeInferenceClientHeaders({});
  // FreeInference names the client from the UA product token at the start.
  assert.match(headers['user-agent'], /^opencode\//);
  assert.match(headers['user-agent'], /AgentForge/);
  assert.equal(headers['x-title'], 'AgentForge');
  assert.equal(headers['x-opencode-client'], 'cli');
  assert.equal(
    freeInferenceClientHeaders({ FREEINFERENCE_USER_AGENT: 'openclaw/1.0' })['user-agent'],
    'openclaw/1.0'
  );
  const agent = fs.readFileSync(new URL('../server/agent.js', import.meta.url), 'utf8');
  assert.ok(agent.includes('defaultHeaders: freeInferenceClientHeaders()'));
  assert.ok(agent.includes("'x-opencode-session': affinity"));
});

test('edit_file file IO is one subrequest each way on the normal path', async () => {
  let downloads = 0;
  let uploads = 0;
  const environment = {
    conversationId: 'budget-test',
    sandbox: {
      fs: {
        async downloadFile() { downloads += 1; return Buffer.from('hello\n', 'utf8'); },
        async uploadFile() { uploads += 1; }
      }
    }
  };
  const read = await readWorkspaceFile(environment, 'src/a.txt');
  assert.equal(read.content, 'hello\n');
  assert.equal(downloads, 1);
  const written = await writeWorkspaceFile(environment, 'src/a.txt', 'hello2\n');
  assert.equal(written.bytes, 7);
  assert.equal(uploads, 1);
});

test('agent loop yields at step boundaries and alarm watchdog resumes', () => {
  const agent = fs.readFileSync(new URL('../server/agent.js', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../worker/app.js', import.meta.url), 'utf8');
  const index = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  assert.ok(agent.includes('assertSubrequestBudget()'));
  assert.ok(agent.includes("emitEvent(run.id, 'segment_yield'"));
  assert.ok(agent.includes('__AGENTFORGE_SCHEDULE_ALARM__'));
  assert.ok(app.includes('getResumableRuns()'));
  assert.ok(index.includes('installSubrequestCounting()'));
  assert.ok(index.includes('withSubrequestBudget'));
  assert.ok(index.includes('Promise.allSettled(segments)'));
});
