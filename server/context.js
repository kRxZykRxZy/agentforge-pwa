// Prompt-cache-friendly context assembly.
//
// FreeInference/DeepSeek-style prefix caching only hits when the new
// request starts with the exact same token prefix as a previous request.
// The rules that keep the cached share above 90% on a long run are:
//
//   1. System prompt and tool definitions are byte-identical every step
//      (canonical key order, fixed tool order, no timestamps/IDs/random
//      values anywhere near the front of the prompt).
//   2. History is append-only. We never use a sliding window and never
//      edit, re-truncate or re-order an earlier message. Each step only
//      appends the new assistant/tool messages, so the previous prompt
//      is a strict prefix of the next prompt and only the newly appended
//      tokens are uncached.
//   3. Tool-call arguments are canonicalised (sorted JSON keys) before
//      they are stored/replayed, so replaying history from the database
//      reproduces the exact bytes that were sent originally.
//   4. Compaction happens once, only above the token threshold, and the
//      resulting summary is checkpointed. It is deterministic (no model
//      call, no timestamps), so the compacted prefix stays stable and
//      cacheable until the next compaction far in the future.

export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 350_000;
export const DEFAULT_COMPACTION_TAIL_TOKENS = 70_000;
const SUMMARY_MAX_CHARS = 48_000; // ~12k tokens

export function compactionThresholdTokens(env = process.env) {
  const value = Number(env.CONTEXT_COMPACTION_TOKENS ?? DEFAULT_COMPACTION_THRESHOLD_TOKENS);
  return Number.isFinite(value) && value >= 10_000 ? Math.floor(value) : DEFAULT_COMPACTION_THRESHOLD_TOKENS;
}

// Conservative, deterministic token estimate. ~4 chars/token for English
// and code; JSON structure overhead included via stringification.
export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.ceil(text.length / 4) + 4;
}

export function estimateMessagesTokens(messages, tools = null) {
  let total = tools ? estimateTokens(tools) : 0;
  for (const message of messages) total += estimateTokens(message);
  return total;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

// Canonicalise a tool-call arguments string: parse + re-stringify with
// sorted keys so the same call always serialises to the same bytes.
export function canonicalToolArguments(raw) {
  if (typeof raw !== 'string') return canonicalJson(raw ?? {});
  try {
    return canonicalJson(JSON.parse(raw || '{}'));
  } catch {
    return raw;
  }
}

export function canonicalToolCall(call) {
  return {
    id: call?.id || '',
    type: 'function',
    function: {
      name: call?.function?.name || '',
      arguments: canonicalToolArguments(call?.function?.arguments ?? '{}')
    }
  };
}

// Normalise a message into a fixed key order with canonical tool calls.
// The same logical message always produces the same JSON bytes.
export function canonicalMessage(message) {
  const out = { role: message.role, content: typeof message.content === 'string' ? message.content : '' };
  if (message.tool_calls?.length) out.tool_calls = message.tool_calls.map(canonicalToolCall);
  if (message.tool_call_id) out.tool_call_id = message.tool_call_id;
  if (message.name) out.name = message.name;
  return out;
}

export function canonicalMessages(messages) {
  return messages.map(canonicalMessage);
}

// Tool definitions: canonicalise each definition once; keep the declared
// order (it is part of the cached prefix and must never change per step).
export function canonicalTools(tools) {
  if (!tools?.length) return tools;
  return tools.map((tool) => sortKeysDeep(tool));
}

function truncateMiddle(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const head = Math.ceil(max * 0.7);
  const tail = Math.max(0, max - head - 24);
  return `${value.slice(0, head)}\n...[truncated]...\n${tail ? value.slice(-tail) : ''}`;
}

const FILE_PATH_RE = /(?:[\w.-]{1,80}\/){1,12}[\w.-]{1,80}\.[a-zA-Z0-9]{1,10}\b/;
const INTERESTING_LINE_RE = /(test|pass|fail|error|exception|exit code|build|deploy|TODO|FIXME|decision|chose|using|installed|created|deleted|renamed|commit|http|localhost|port \d+)/i;

function collectPaths(text, into) {
  // Scan whitespace-delimited tokens only, skipping huge blobs (tool output
  // can be one 16k-char token; a path regex over that backtracks badly).
  for (const token of String(text ?? '').split(/\s+/)) {
    if (into.size >= 300) return;
    if (token.length > 220 || !token.includes('/')) continue;
    const match = token.match(FILE_PATH_RE);
    if (match) into.add(match[0]);
  }
}

// Deterministic extractive summary of the compacted prefix. Preserves the
// original task, later user instructions, assistant decisions/progress,
// files touched, and tool calls with their outcomes. No timestamps, no
// randomness: the same input always yields the same summary bytes.
export function summariseMessages(messages) {
  const userInstructions = [];
  const decisions = [];
  const toolResults = [];
  const paths = new Set();
  let previousSummary = '';

  for (const message of messages) {
    const content = String(message.content ?? '');
    collectPaths(content, paths);
    if (content.startsWith('[Context summary')) {
      previousSummary = content;
      continue;
    }
    if (message.role === 'user') {
      userInstructions.push(truncateMiddle(content, 4000));
    } else if (message.role === 'assistant') {
      if (content.trim()) decisions.push(truncateMiddle(content, 1200));
      for (const call of message.tool_calls || []) {
        collectPaths(call.function?.arguments, paths);
      }
    } else if (message.role === 'tool') {
      const interesting = content.split('\n').filter((line) => INTERESTING_LINE_RE.test(line)).slice(0, 6).join('\n');
      toolResults.push(
        `- ${message.name || 'tool'}: ${truncateMiddle(content, 500)}${interesting ? `\n  key lines: ${truncateMiddle(interesting, 500)}` : ''}`
      );
    } else if (message.role === 'system' && content.trim()) {
      decisions.push(`[instruction] ${truncateMiddle(content, 600)}`);
    }
  }

  const sections = [
    '[Context summary — earlier conversation compacted to save context. Continue the task from here; do not restart or repeat completed work.]'
  ];
  if (previousSummary) sections.push(`## Earlier summary\n${truncateMiddle(previousSummary, 16000)}`);
  if (userInstructions.length) {
    sections.push(`## Task and user instructions\n${userInstructions.map((item, i) => `${i + 1}. ${item}`).join('\n')}`);
  }
  if (paths.size) sections.push(`## Files and paths mentioned\n${[...paths].sort().join('\n')}`);
  if (decisions.length) {
    // Keep earliest decisions (architecture choices) plus the most recent.
    const kept = decisions.length > 60
      ? [...decisions.slice(0, 10), '[...middle progress omitted...]', ...decisions.slice(-50)]
      : decisions;
    sections.push(`## Decisions and progress\n${kept.join('\n---\n')}`);
  }
  if (toolResults.length) {
    const keptTools = toolResults.length > 80
      ? [...toolResults.slice(0, 10), '[...middle tool results omitted...]', ...toolResults.slice(-70)]
      : toolResults;
    sections.push(`## Tool results (condensed)\n${keptTools.join('\n')}`);
  }
  return truncateMiddle(sections.join('\n\n'), SUMMARY_MAX_CHARS);
}

// Choose how many leading messages to compact: everything except a recent
// tail of ~tailTokens, never splitting a tool_call/tool pair (the tail
// must not start with an orphan tool message).
export function compactionCutIndex(messages, tailTokens = DEFAULT_COMPACTION_TAIL_TOKENS) {
  let tail = 0;
  let cut = messages.length;
  while (cut > 0) {
    const tokens = estimateTokens(messages[cut - 1]);
    if (tail + tokens > tailTokens && messages.length - cut >= 10) break;
    tail += tokens;
    cut -= 1;
  }
  while (cut < messages.length && messages[cut].role === 'tool') cut += 1;
  return cut;
}

// Compact `messages` (history only, without the system prompt) if the
// estimated total (including system + tools overhead) exceeds the
// threshold. Returns { messages, compacted, summary, cut } where `cut`
// is the number of leading history messages folded into the summary.
export function compactHistory(messages, {
  overheadTokens = 0,
  thresholdTokens = DEFAULT_COMPACTION_THRESHOLD_TOKENS,
  tailTokens = DEFAULT_COMPACTION_TAIL_TOKENS
} = {}) {
  const canonical = canonicalMessages(messages);
  const total = overheadTokens + estimateMessagesTokens(canonical);
  if (total <= thresholdTokens) return { messages: canonical, compacted: false, summary: null, cut: 0, totalTokens: total };
  const cut = compactionCutIndex(canonical, tailTokens);
  if (cut <= 0) return { messages: canonical, compacted: false, summary: null, cut: 0, totalTokens: total };
  const summary = summariseMessages(canonical.slice(0, cut));
  const compacted = [{ role: 'user', content: summary }, ...canonical.slice(cut)];
  return {
    messages: compacted,
    compacted: true,
    summary,
    cut,
    totalTokens: overheadTokens + estimateMessagesTokens(compacted)
  };
}

// Share of `next` prompt tokens that are an exact prefix of `previous`,
// i.e. the best achievable cached-input share for that step.
export function prefixCacheShare(previousMessages, nextMessages) {
  const previous = JSON.stringify(previousMessages);
  const next = JSON.stringify(nextMessages);
  let common = 0;
  const limit = Math.min(previous.length, next.length);
  while (common < limit && previous[common] === next[common]) common += 1;
  // The previous prompt ends with "]"; the shared message prefix is
  // everything before that closing bracket.
  const shared = Math.max(0, Math.min(common, previous.length - 1));
  return next.length ? shared / next.length : 1;
}
