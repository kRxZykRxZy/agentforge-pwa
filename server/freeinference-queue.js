// In-memory FIFO queue for FreeInference requests.
//
// FreeInference is called strictly one request at a time (concurrency = 1):
// every caller enqueues here and tasks start in arrival order. The queue
// lives in RAM only, so queued work is lost on restart by design.
//
// Timeout / cancellation semantics:
// - While queued: an AbortSignal abort or queueTimeoutMs removes the entry
//   before it ever runs and rejects the caller.
// - While running: abort/timeout rejects the caller immediately and aborts
//   the signal handed to the task, but the single slot is only released
//   when the task actually settles. That keeps the "never 2 concurrent
//   provider requests" guarantee even if a task ignores its abort signal.

export class QueueTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueueTimeoutError';
    this.code = 'FREEINFERENCE_QUEUE_TIMEOUT';
  }
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The FreeInference request was cancelled.');
  error.name = 'AbortError';
  return error;
}

export class FifoQueue {
  #queue = [];
  #running = null;
  #completed = 0;
  #rejected = 0;

  get stats() {
    return {
      concurrency: 1,
      running: this.#running ? 1 : 0,
      queued: this.#queue.length,
      completed: this.#completed,
      rejected: this.#rejected
    };
  }

  enqueue(task, { signal, queueTimeoutMs, executionTimeoutMs } = {}) {
    if (typeof task !== 'function') return Promise.reject(new TypeError('Queue task must be a function.'));
    if (signal?.aborted) return Promise.reject(abortError(signal));

    return new Promise((resolve, reject) => {
      const entry = {
        task,
        signal,
        queueTimeoutMs,
        executionTimeoutMs,
        resolve,
        reject,
        settled: false,
        queueTimer: null,
        onAbort: null
      };

      const settleQueued = (error) => {
        if (entry.settled) return;
        const index = this.#queue.indexOf(entry);
        if (index === -1) return; // already running; handled by runner
        this.#queue.splice(index, 1);
        entry.settled = true;
        this.#rejected += 1;
        this.#cleanup(entry);
        reject(error);
      };
      entry.settleQueued = settleQueued;

      if (signal) {
        entry.onAbort = () => settleQueued(abortError(signal));
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (Number.isFinite(queueTimeoutMs) && queueTimeoutMs > 0) {
        entry.queueTimer = setTimeout(() => {
          settleQueued(new QueueTimeoutError(
            `FreeInference request waited over ${Math.round(queueTimeoutMs / 1000)}s in the queue and was dropped before running.`
          ));
        }, queueTimeoutMs);
        entry.queueTimer.unref?.();
      }

      this.#queue.push(entry);
      this.#pump();
    });
  }

  #cleanup(entry) {
    if (entry.queueTimer) clearTimeout(entry.queueTimer);
    entry.queueTimer = null;
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  }

  #pump() {
    if (this.#running || this.#queue.length === 0) return;
    const entry = this.#queue.shift();
    this.#running = entry;
    this.#cleanup(entry); // queue-wait abort/timeout no longer apply

    const controller = new AbortController();
    let callerSettled = false;
    let executionTimer = null;

    const settleCaller = (fn, value) => {
      if (callerSettled) return;
      callerSettled = true;
      entry.settled = true;
      if (executionTimer) clearTimeout(executionTimer);
      if (entry.signal) entry.signal.removeEventListener('abort', onCallerAbort);
      fn(value);
    };
    const onCallerAbort = () => {
      controller.abort(abortError(entry.signal));
      this.#rejected += 1;
      settleCaller(entry.reject, abortError(entry.signal));
    };

    if (entry.signal) {
      if (entry.signal.aborted) {
        this.#running = null;
        this.#rejected += 1;
        settleCaller(entry.reject, abortError(entry.signal));
        this.#pump();
        return;
      }
      entry.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (Number.isFinite(entry.executionTimeoutMs) && entry.executionTimeoutMs > 0) {
      executionTimer = setTimeout(() => {
        const error = new QueueTimeoutError(
          `FreeInference request exceeded ${Math.round(entry.executionTimeoutMs / 1000)}s and was aborted.`
        );
        controller.abort(error);
        this.#rejected += 1;
        settleCaller(entry.reject, error);
      }, entry.executionTimeoutMs);
      executionTimer.unref?.();
    }

    (async () => entry.task(controller.signal))()
      .then((value) => {
        if (!callerSettled) this.#completed += 1;
        settleCaller(entry.resolve, value);
      })
      .catch((error) => {
        if (!callerSettled) this.#rejected += 1;
        settleCaller(entry.reject, error);
      })
      .finally(() => {
        // Slot frees only once the task truly settles, even after a
        // caller-side timeout/cancel, preserving strict concurrency = 1.
        if (executionTimer) clearTimeout(executionTimer);
        this.#running = null;
        this.#pump();
      });
  }
}

const queueTimeoutMs = Number(process.env.FREEINFERENCE_QUEUE_TIMEOUT_MS ?? 1800000);
const executionTimeoutMs = Number(process.env.FREEINFERENCE_EXECUTION_TIMEOUT_MS ?? 1200000);

export const freeInferenceQueue = new FifoQueue();

export function enqueueFreeInference(task, { signal } = {}) {
  return freeInferenceQueue.enqueue(task, {
    signal,
    queueTimeoutMs: Number.isFinite(queueTimeoutMs) && queueTimeoutMs > 0 ? queueTimeoutMs : undefined,
    executionTimeoutMs: Number.isFinite(executionTimeoutMs) && executionTimeoutMs > 0 ? executionTimeoutMs : undefined
  });
}

export function freeInferenceQueueStats() {
  return freeInferenceQueue.stats;
}
