// Cloudflare Workers subrequest budget segmentation.
//
// A whole agent run used to execute inside ONE Worker invocation (the
// POST that started it, via waitUntil). Free-plan invocations allow 50
// subrequests total, so after ~10 model/tool steps every fetch failed
// with "Too many subrequests by single Worker invocation" — surfacing
// in whichever tool happened to be next (edit_file, shell, model call).
//
// Fix: count fetches per invocation (AsyncLocalStorage context opened
// by the Worker entry for fetch/alarm/websocket events; waitUntil work
// inherits the originating invocation's context, matching how Cloudflare
// charges it). The agent loop checks the budget at model-step
// boundaries — where conversation history is already persisted — and
// yields: the run stays 'running', a DO alarm (fresh invocation, fresh
// budget) resumes it seconds later. On the Node host no fetch wrapper
// is installed and the count stays 0, so runs never yield there.
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export class SegmentYieldError extends Error {
  constructor(used, limit) {
    super(`Segment yield: ${used} subrequests used in this Worker invocation (segment limit ${limit}); resuming in a fresh invocation via alarm.`);
    this.name = 'SegmentYieldError';
    this.code = 'SEGMENT_YIELD';
    this.used = used;
    this.limit = limit;
  }
}

export function isSegmentYield(error) {
  return error?.code === 'SEGMENT_YIELD';
}

// Open a fresh per-invocation budget context.
export function withSubrequestBudget(callback) {
  return storage.run({ count: 0 }, callback);
}

export function noteSubrequest() {
  const store = storage.getStore();
  if (store) store.count += 1;
  return store?.count || 0;
}

export function subrequestsUsed() {
  return storage.getStore()?.count || 0;
}

// Segment limit: yield well before the 50-subrequest free-plan ceiling
// so the in-flight tool batch, snapshot flush and sandbox pause still
// fit. AGENTFORGE_SUBREQUEST_LIMIT=0 disables yielding (paid plan).
export function subrequestSegmentLimit(env = process.env) {
  const raw = Number(env.AGENTFORGE_SUBREQUEST_LIMIT ?? 30);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(5, Math.floor(raw));
}

// Throw SegmentYieldError when this invocation has spent its segment
// budget. Only active on Workers (fetch wrapper installed + context
// open); a no-op on Node and in tests without a budget context.
export function assertSubrequestBudget(env = process.env) {
  if (!globalThis.__AGENTFORGE_WORKER__) return;
  const limit = subrequestSegmentLimit(env);
  if (!limit) return;
  const used = subrequestsUsed();
  if (used >= limit) throw new SegmentYieldError(used, limit);
}

// Wrap global fetch once so every outbound request in this isolate is
// charged to the current invocation's budget context. Daytona/OpenAI
// SDKs and snapshot uploads all go through global fetch on Workers.
export function installSubrequestCounting() {
  if (globalThis.__AGENTFORGE_FETCH_COUNTED__) return false;
  const original = globalThis.fetch;
  if (typeof original !== 'function') return false;
  globalThis.__AGENTFORGE_FETCH_COUNTED__ = true;
  globalThis.__AGENTFORGE_WORKER__ = true;
  globalThis.fetch = function countedFetch(...args) {
    noteSubrequest();
    return original.apply(this, args);
  };
  return true;
}
