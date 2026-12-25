import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalMessage, canonicalMessages, canonicalTools, canonicalToolArguments,
  compactHistory, estimateMessagesTokens, prefixCacheShare,
  DEFAULT_COMPACTION_THRESHOLD_TOKENS
} from '../server/context.js';
const TOOL_DEFINITIONS = [{ type: 'function', function: { name: 'shell_exec', description: 'x'.repeat(2000), parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }];

test('canonical serialisation is byte-stable regardless of key order', () => {
  const a = canonicalMessage({ content: 'hi', role: 'assistant', tool_calls: [{ type: 'function', id: '1', function: { arguments: '{"b":2,"a":1}', name: 'shell_exec' } }] });
  const b = canonicalMessage({ role: 'assistant', content: 'hi', tool_calls: [{ id: '1', function: { name: 'shell_exec', arguments: '{ "a" : 1, "b" : 2 }' } }] });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(canonicalToolArguments('{"z":[3,{"b":1,"a":2}]}'), '{"z":[3,{"a":2,"b":1}]}');
  assert.equal(JSON.stringify(canonicalTools(TOOL_DEFINITIONS)), JSON.stringify(canonicalTools(TOOL_DEFINITIONS)));
});

test('append-only steps keep previous prompt as strict prefix (>90% cached share)', () => {
  // Simulate a long agent run: stable system+tools prefix, history only
  // appended. Cached share per step = previous prompt / new prompt.
  const system = { role: 'system', content: 'S'.repeat(4000) };
  const toolsTokens = estimateMessagesTokens([], canonicalTools(TOOL_DEFINITIONS));
  let messages = [system, { role: 'user', content: 'Build the app. '.repeat(200) }];
  let cached = 0;
  let total = 0;
  let previousTokens = estimateMessagesTokens(messages) + toolsTokens;
  for (let step = 0; step < 40; step += 1) {
    const before = messages;
    messages = [
      ...messages,
      canonicalMessage({ role: 'assistant', content: `step ${step}`, tool_calls: [{ id: `c${step}`, function: { name: 'shell_exec', arguments: `{"command":"npm test ${step}"}` } }] }),
      canonicalMessage({ role: 'tool', tool_call_id: `c${step}`, name: 'shell_exec', content: `output ${step} `.repeat(300) })
    ];
    // Previous messages are a strict prefix of the next prompt.
    assert.ok(prefixCacheShare(before, messages) > 0.9 || step < 10);
    const promptTokens = estimateMessagesTokens(messages) + toolsTokens;
    if (step >= 10) { cached += previousTokens; total += promptTokens; }
    previousTokens = promptTokens;
  }
  assert.ok(cached / total > 0.9, `aggregate cached share ${cached / total}`);
});

test('no compaction at or below 350k tokens', () => {
  assert.equal(DEFAULT_COMPACTION_THRESHOLD_TOKENS, 350_000);
  const messages = [{ role: 'user', content: 'x'.repeat(100_000) }];
  const result = compactHistory(messages);
  assert.equal(result.compacted, false);
  assert.equal(result.messages.length, 1);
});

test('compaction above 350k preserves task, files, decisions and tool results', () => {
  const messages = [
    { role: 'user', content: 'Build PulseDesk SaaS in src/App.tsx and server/index.js. Use SQLite.' },
    { role: 'assistant', content: 'Decision: using Express + Prisma. Created server/index.js.', tool_calls: [{ id: '1', function: { name: 'write_file', arguments: '{"path":"server/index.js","content":"..."}' } }] },
    { role: 'tool', tool_call_id: '1', name: 'write_file', content: 'wrote server/index.js, tests pass, exit code 0' }
  ];
  // Pad past 350k estimated tokens (~1.4M chars) with tool output.
  for (let i = 0; i < 90; i += 1) {
    messages.push({ role: 'assistant', content: `progress ${i}`, tool_calls: [{ id: `c${i}`, function: { name: 'shell_exec', arguments: `{"command":"npm run build ${i}"}` } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, name: 'shell_exec', content: `build output ${i} ` + 'y'.repeat(16_000) });
  }
  messages.push({ role: 'user', content: 'Latest instruction: keep going.' });

  const before = estimateMessagesTokens(canonicalMessages(messages));
  assert.ok(before > 350_000, `before=${before}`);
  const result = compactHistory(messages);
  assert.equal(result.compacted, true);
  assert.ok(result.totalTokens < 120_000, `after=${result.totalTokens}`);
  assert.match(result.summary, /PulseDesk/);
  assert.match(result.summary, /server\/index\.js/);
  assert.match(result.summary, /Decision: using Express/);
  assert.match(result.summary, /write_file/);
  // Tail kept verbatim, no orphan tool message at the boundary.
  assert.equal(result.messages[result.messages.length - 1].content, 'Latest instruction: keep going.');
  assert.notEqual(result.messages[1].role, 'tool');
  // Deterministic: same input -> identical summary bytes (cache-stable).
  assert.equal(compactHistory(messages).summary, result.summary);
});

test('compacted prefix stays append-only stable afterwards', () => {
  const history = [{ role: 'user', content: 'task '.repeat(100) }];
  for (let i = 0; i < 90; i += 1) {
    history.push({ role: 'tool', tool_call_id: `c${i}`, name: 'shell_exec', content: 'z'.repeat(16_000) });
  }
  const first = compactHistory(history);
  assert.equal(first.compacted, true);
  const next = [...first.messages, { role: 'assistant', content: 'continuing' }];
  assert.ok(prefixCacheShare(first.messages, next) > 0.99);
});
