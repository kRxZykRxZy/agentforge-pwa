import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanSteps, normaliseTodos, aggregateUsage, parseSandboxResources } from '../server/features.js';

test('plan steps parsed from numbered list', () => {
  assert.deepEqual(parsePlanSteps('Intro\n1. Inspect workspace\n2. **Build API**\n- Write tests\nDone'),
    ['Inspect workspace', 'Build API', 'Write tests']);
});
test('todos normalised', () => {
  assert.deepEqual(normaliseTodos([{ title: 'A', status: 'done' }, { title: 'B', status: 'bogus' }, { title: '' }]),
    [{ title: 'A', status: 'done' }, { title: 'B', status: 'pending' }]);
  assert.equal(normaliseTodos([]), null);
});
test('usage aggregated with cache share and cost', () => {
  const totals = aggregateUsage([
    { model: 'a', prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 900, cost_usd: 0.001 },
    { model: 'a', prompt_tokens: 1000, completion_tokens: 50, cached_tokens: 950, cost_usd: 0.002 }
  ]);
  assert.equal(totals.calls, 2);
  assert.equal(totals.cachedShare, 92.5);
  assert.equal(totals.costUsd, 0.003);
  assert.equal(totals.byModel.a.promptTokens, 2000);
});
test('sandbox resources parsed', () => {
  const r = parseSandboxResources('LOAD=1.00\nCORES=2\nMEM=1024 4096\nDISK=1048576 10485760\n');
  assert.equal(r.cpuLoadPercent, 50);
  assert.equal(r.ramPercent, 25);
  assert.equal(r.diskPercent, 10);
});
