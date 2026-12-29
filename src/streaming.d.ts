export type StreamingState = {
  text: string;
  thinking: string;
  segment: string | number | null;
  seenEventIds: Set<number>;
};
export declare function createStreamingState(): StreamingState;
export declare function eventIdOf(event: unknown): number;
export declare function applyStreamingEvent(state: StreamingState, event: unknown): boolean;
export declare function streamingStateFromHistory(events: unknown[]): StreamingState;
