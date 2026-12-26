// Real reasoning-effort support: UI -> API -> FreeInference.
// Levels mirror OpenAI-compatible reasoning_effort values. `none` is sent
// explicitly (not omitted) so the picker actually disables thinking on
// models that support it; unsupported levels downgrade on provider 400.
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_REASONING_LEVEL = 'medium';

export function normaliseReasoningLevel(value, fallback = null) {
  const level = String(value ?? '').trim().toLowerCase();
  return REASONING_LEVELS.includes(level) ? level : fallback;
}

// Output budget grows with effort so high/xhigh/max thinking is not
// truncated by a fixed 4096 max_tokens.
export function maxTokensForReasoning(level) {
  return {
    none: 4096, minimal: 4096, low: 6144, medium: 8192,
    high: 12288, xhigh: 16384, max: 16384
  }[normaliseReasoningLevel(level, DEFAULT_REASONING_LEVEL)];
}

// Next lower level to retry when a model rejects the requested effort.
// Returns null when there is nothing lower to try (omit the parameter).
export function downgradeReasoningLevel(level) {
  const order = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'];
  const index = order.indexOf(normaliseReasoningLevel(level, ''));
  if (index < 0 || index === order.length - 1) return null;
  return order[index + 1];
}

export function isReasoningRejection(error) {
  const status = error?.statusCode ?? error?.status ?? error?.response?.status;
  if (status !== 400 && status !== 422) return false;
  const text = `${error?.message || ''} ${error?.error?.message || ''} ${error?.param || ''}`.toLowerCase();
  return /reasoning|effort|thinking/.test(text);
}

// Executor cycle budgets: a Persistent cycle must be able to finish a
// real chunk of work before the supervisor reviews it.
export function cycleBudgets(env = process.env) {
  const num = (name, fallback, min, max) => {
    const value = Number(env[name] ?? fallback);
    return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
  };
  return {
    agentToolCalls: num('MAX_AGENT_TOOL_CALLS', 60, 1, 500),
    persistentToolCalls: num('PERSISTENT_EXECUTOR_TOOL_CALLS', 120, 1, 1000),
    subagentToolCalls: num('SUBAGENT_TOOL_CALLS', 30, 1, 200),
    reviewIntervalSeconds: num('PERSISTENT_REVIEW_INTERVAL_SECONDS', 0, 0, 3600),
    requestTimeoutMs: num('FREEINFERENCE_REQUEST_TIMEOUT_MS', 900000, 30000, 3600000)
  };
}
