import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStreamingEvent, createStreamingState, streamingStateFromHistory } from '../src/streaming.js';

test('generating text holds only the current segment, not prior segments', () => {
  const state = createStreamingState();
  const events = [
    { event_id: 1, type: 'model_start', segment: '1:1' },
    { event_id: 2, type: 'token', segment: '1:1', token: 'First segment.' },
    { event_id: 3, type: 'tool_start' },
    { event_id: 4, type: 'model_start', segment: '1:2' },
    { event_id: 5, type: 'token', segment: '1:2', token: 'Second ' },
    { event_id: 6, type: 'token', segment: '1:2', token: 'segment.' }
  ];
  for (const event of events) applyStreamingEvent(state, event);
  assert.equal(state.text, 'Second segment.');
});

test('replayed token events are deduped by event_id', () => {
  const state = createStreamingState();
  const token = { event_id: 7, type: 'token', segment: '1:1', token: 'Hello' };
  assert.equal(applyStreamingEvent(state, token), true);
  assert.equal(applyStreamingEvent(state, token), false);
  assert.equal(applyStreamingEvent(state, { ...token }), false);
  assert.equal(state.text, 'Hello');
});

test('new segment without boundary event does not concatenate', () => {
  const state = createStreamingState();
  applyStreamingEvent(state, { event_id: 1, type: 'token', segment: '1:1', token: 'Alpha' });
  applyStreamingEvent(state, { event_id: 2, type: 'token', segment: '1:2', token: 'Beta' });
  assert.equal(state.text, 'Beta');
});

test('history rebuild keeps only current segment and marks events seen', () => {
  const history = [
    { event_id: 1, type: 'model_start', segment: '1:1' },
    { event_id: 2, type: 'token', segment: '1:1', token: 'Old.' },
    { event_id: 3, type: 'assistant_message', segment: '1:1' },
    { event_id: 4, type: 'model_start', segment: '1:2' },
    { event_id: 5, type: 'token', segment: '1:2', token: 'Current.' }
  ];
  const state = streamingStateFromHistory(history);
  assert.equal(state.text, 'Current.');
  // Replay after reconnect appends nothing twice.
  for (const event of history) assert.equal(applyStreamingEvent(state, event), false);
  assert.equal(state.text, 'Current.');
});
