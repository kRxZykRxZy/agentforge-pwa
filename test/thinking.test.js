import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyStreamingEvent, createStreamingState, streamingStateFromHistory } from '../src/streaming.js';

test('live thinking accumulates separately from answer text, per segment', () => {
  const state = createStreamingState();
  const events = [
    { event_id: 1, type: 'model_start', segment: '1:1' },
    { event_id: 2, type: 'reasoning_token', segment: '1:1', token: 'Plan: ' },
    { event_id: 3, type: 'reasoning_token', segment: '1:1', token: 'check files.' },
    { event_id: 4, type: 'token', segment: '1:1', token: 'Done.' }
  ];
  for (const e of events) applyStreamingEvent(state, e);
  assert.equal(state.thinking, 'Plan: check files.');
  assert.equal(state.text, 'Done.');
  // Replay deduped: thinking not doubled on reconnect.
  for (const e of events) assert.equal(applyStreamingEvent(state, e), false);
  assert.equal(state.thinking, 'Plan: check files.');
  // Segment saved (thinking in message metadata): live section clears.
  applyStreamingEvent(state, { event_id: 5, type: 'tool_start' });
  assert.equal(state.thinking, '');
  assert.equal(state.text, '');
});

test('thinking-only segment then new segment does not concatenate', () => {
  const history = [
    { event_id: 1, type: 'reasoning_token', segment: 'chat', token: 'hmm' },
    { event_id: 2, type: 'reasoning_token', segment: 'plan', token: 'steps' }
  ];
  const state = streamingStateFromHistory(history);
  assert.equal(state.thinking, 'steps');
});

test('server streams reasoning and UI renders it collapsed by default', () => {
  const agent = fs.readFileSync(new URL('../server/agent.js', import.meta.url), 'utf8');
  assert.match(agent, /delta\.reasoning_content, delta\.reasoning, delta\.thinking/);
  assert.match(agent, /'reasoning_token'/);
  assert.match(agent, /'subagent_reasoning_token'/);
  // Chat/plan persist thinking so it survives reload.
  assert.ok((agent.match(/metadata: result\.reasoningContent \? \{ reasoning_content: result\.reasoningContent \}/g) || []).length >= 2);
  const ui = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(ui, /function ThinkingDetails/);
  assert.match(ui, /<details className="thinking-details">/);
  assert.doesNotMatch(ui, /<details[^>]*\bopen\b/);
  assert.match(ui, /message\.metadata\?\.reasoning_content/);
  assert.match(ui, /streamingThinking/);
});
