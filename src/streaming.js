// Streaming assistant-text assembly.
//
// An agent run emits many assistant segments (one per model step, split
// by tool calls). Each finished segment is saved and shown as its own
// message bubble, so the live "Generating" bubble must only ever hold
// the CURRENT segment. Appending every token into one string repeated
// all prior segments (concatenated, no spacing) underneath the saved
// messages. Token events can also be replayed on reconnect/history
// reload, so events are deduped by event_id before anything is applied.

const SEGMENT_BOUNDARY_EVENTS = new Set([
  'model_start', 'tool_start', 'assistant_message', 'complete',
  'review_start', 'round', 'error'
]);

export function createStreamingState() {
  return { text: '', segment: null, seenEventIds: new Set() };
}

export function eventIdOf(event) {
  const id = Number(event?.event_id ?? event?.id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : 0;
}

/**
 * Apply one live event. Returns true if the event was new (not a replay
 * duplicate) and should be processed by the caller.
 */
export function applyStreamingEvent(state, event) {
  const eventId = eventIdOf(event);
  if (eventId) {
    if (state.seenEventIds.has(eventId)) return false;
    state.seenEventIds.add(eventId);
  }
  if (event?.type === 'token' && typeof event.token === 'string') {
    const segment = event.segment ?? null;
    if (segment !== null && state.segment !== null && segment !== state.segment) {
      // A new model segment started without an explicit boundary event
      // reaching us first: never concatenate it onto the prior segment.
      state.text = '';
    }
    if (segment !== null) state.segment = segment;
    state.text += event.token;
  } else if (SEGMENT_BOUNDARY_EVENTS.has(event?.type)) {
    // Segment finished (saved as a message) or a new one is starting:
    // the generating bubble starts empty for the next segment.
    state.text = '';
    state.segment = event?.type === 'model_start' ? (event.segment ?? null) : null;
  } else if (event?.type === 'status' && ['completed', 'failed', 'cancelled'].includes(event.status)) {
    state.text = '';
    state.segment = null;
  }
  return true;
}

/** Rebuild streaming state from run history (reconnect / page reload). */
export function streamingStateFromHistory(events) {
  const state = createStreamingState();
  for (const event of events || []) applyStreamingEvent(state, event);
  return state;
}
