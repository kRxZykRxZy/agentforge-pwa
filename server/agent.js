import OpenAI from 'openai';
import {
  db, appendMessage, getMessages, getAllMessages, getMessagesAfter,
  getContextCompaction, setContextCompaction, getRun, updateRun, emitEvent
} from './db.js';
import {
  canonicalMessage, canonicalMessages, canonicalTools, canonicalToolCall,
  compactHistory, compactionThresholdTokens, estimateTokens, prefixDebug
} from './context.js';
import { TOOL_DEFINITIONS, executeTool } from './tools.js';
import { randomUUID, createHash } from 'node:crypto';
import { getConversationEnvironment, pauseConversationSandbox, terminateConversationCommands } from './daytona.js';
import { enqueueFreeInference, freeInferenceQueueStats } from './freeinference-queue.js';
import { freeInferenceKeys, activeKeyIndex, isRolloverError, rolloverKey, freeInferenceAccountStatus, freeInferenceClientHeaders } from './freeinference-keys.js';
import { assertSubrequestBudget, isSegmentYield } from './subrequest-budget.js';
export { freeInferenceAccountStatus };
import { parsePlanSteps, normaliseTodos , filterChatModels } from './features.js';
import { normaliseReasoningLevel, maxTokensForReasoning, downgradeReasoningLevel, isReasoningRejection, cycleBudgets } from './reasoning.js';

export { freeInferenceQueueStats };

const baseURL = process.env.FREEINFERENCE_BASE_URL || 'https://freeinference.org/v1';
const configuredMaxPersistentHours = Number(process.env.PERSISTENT_MAX_HOURS ?? 24);
// Executor cycles get a real budget (default 120 tool calls persistent /
// 60 agent / 30 subagent, no forced wait between cycles) so a cycle can
// finish a chunk of work before supervisor review interrupts it.
const budgets = cycleBudgets();
const maxToolCalls = budgets.agentToolCalls;
const persistentToolCalls = budgets.persistentToolCalls;
const maxSubagents = 3;
const subagentToolLimit = budgets.subagentToolCalls;
const reviewIntervalSeconds = budgets.reviewIntervalSeconds;
const maxPersistentHours = Number.isFinite(configuredMaxPersistentHours) ? Math.max(1, Math.min(24, Math.floor(configuredMaxPersistentHours))) : 24;
const activeRuns = new Map();
const subagentCounts = new Map();
const pausedDeadlineTimers = new Map();

function getClient(keyIndex = activeKeyIndex()) {
  const keys = freeInferenceKeys();
  const apiKey = keys[keyIndex];
  if (!apiKey) throw new Error('FREEINFERENCE_API_KEY is not set in the backend environment.');
  // Identify as an OpenCode/OpenClaw-style agent client (UA product
  // token first) instead of the generic OpenAI SDK default.
  return new OpenAI({
    apiKey, baseURL, timeout: budgets.requestTimeoutMs, maxRetries: 0,
    defaultHeaders: freeInferenceClientHeaders()
  });
}

export async function fetchProviderModels() {
  // Every FreeInference request goes through the in-memory FIFO queue:
  // strictly one concurrent request, in arrival order.
  return enqueueFreeInference(async (signal) => {
    const keys = freeInferenceKeys();
    let lastError;
    for (let attempt = 0; attempt < Math.max(1, keys.length); attempt++) {
      const keyIndex = activeKeyIndex(keys);
      try {
        const result = await getClient(keyIndex).models.list({ signal });
        return filterChatModels(result.data || []).map((model) => ({ id: model.id, owned_by: model.owned_by || null }));
      } catch (error) {
        lastError = error;
        if (!isRolloverError(error) || rolloverKey(keyIndex, error, keys) < 0) throw error;
        console.warn(`FreeInference account ${keyIndex + 1} failed; rolled over to account ${activeKeyIndex(keys) + 1}.`);
      }
    }
    throw lastError;
  });
}

const agentSystemPrompt = `You are AgentForge, an autonomous software and research agent working inside a dedicated persistent Daytona Linux sandbox.

WORKSPACE
- Each Agent or Persistent conversation owns one persistent Daytona sandbox. Its /workspace filesystem, running processes and shell session survive pauses and later turns.
- The backend resumes the same sandbox when a new question arrives, and pauses it after a run finishes. Chat mode has no sandbox.
- You have Bash, Node.js, npm, Git, Python 3 and common Unix tools through shell_exec.
- You can inspect, create, edit, build, test and run files. Use the dedicated file and Git tools when convenient.
- Prefer edit_file with a unified diff for changes to existing files (send only the diff); use write_file for new files or full rewrites. Read the file first so diff context matches exactly.
- Persistent memory is a shared list across conversations: use memory_search/memory_read at the start of a task to recall relevant user preferences, project facts and skills, and memory_add to save durable facts, decisions and reusable workflows. Never store secrets in memory.
- NEVER run a server, tunnel, watcher or REPL in the foreground in shell_exec: it blocks the single shared shell session and every later command times out. Start long-running processes in the background instead, e.g. nohup npm start > /tmp/app.log 2>&1 & echo $!, then poll the log/port with separate short commands.
- You may delegate focused tasks with spawn_subagent. Subagents share this exact sandbox and workspace; they cannot create nested subagents.
- Use search_web for external web research and current facts; cite result URLs in your final response. Use http_get when you need to inspect a specific URL.
- The sandbox is isolated from the user's host machine. Do not claim to have accessed the host.

WORKING RULES
- First inspect the existing workspace before changing anything. Preserve existing user work.
- Plan substantial tasks, then make concrete changes and run relevant checks. Use update_todo at the start with your steps and update it as each step starts/finishes.
- Use tools to verify results. Do not claim tests passed unless you ran them and saw a successful exit code.
- Explain failures accurately and continue fixing them when feasible.
- Prefer complete, maintainable implementations over placeholders. Add or update documentation when useful.
- Use JSON arguments that conform exactly to each tool schema. Never wrap arguments in markdown fences.
- Keep tool calls purposeful. Never expose secrets, tokens, environment variables or credential files in responses.
- Saved GitHub/Cloudflare credentials are NOT in the sandbox shell. To push use github_push (create_repo:true for a new repo); to deploy use cloudflare_deploy. Never ask for tokens or try shell git push/wrangler with credentials.
- Ask for clarification only when an essential decision cannot be safely inferred. Otherwise make a reasonable engineering choice and state it.
- When the task is complete, summarise what changed, files touched, tests run and remaining caveats.`;

const chatSystemPrompt = `You are AgentForge, a capable assistant. Answer directly, clearly and accurately. You are in Chat mode: no shell, file, Git or network tools are available. Do not claim to have changed files or executed commands.`;

const persistentReviewerPrompt = `You are the persistent-work supervisor for an autonomous coding/research agent. Your job is to independently review the goal, the executor's latest work and evidence, identify incomplete or weak areas, and direct further useful work. Be critical and specific. Do not merely praise progress.

Return ONLY a JSON object with this exact shape:
{"status":"continue"|"complete","findings":["..."],"next_instruction":"...","confidence":0.0}

Choose complete only when the requested goal is genuinely satisfied, relevant checks have passed, and no meaningful next action remains. Otherwise choose continue. next_instruction should be concrete and useful, naming relevant files or commands where helpful. Look for missing edge cases, tests, documentation, integration problems, regressions, runtime behaviour and unverified claims. Do not ask the executor to repeat work that is already evidenced. A persistent run has a user-defined deadline; stop once the goal is actually complete rather than manufacturing pointless work.`;

function decodeMessages(rows) {
  return rows.map((row) => {
    const message = { role: row.role, content: row.content || '' };
    if (row.metadata?.tool_calls) message.tool_calls = row.metadata.tool_calls;
    if (row.metadata?.reasoning_content) message.reasoning_content = row.metadata.reasoning_content;
    if (row.metadata?.tool_call_id) message.tool_call_id = row.metadata.tool_call_id;
    if (row.role === 'tool' && row.metadata?.name) message.name = row.metadata.name;
    return message;
  });
}

function safeJson(value, max = 10000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length > max ? `${text.slice(0, max)}\n...[output truncated]` : text;
}

const lastRequestByScope = new Map();

async function streamCompletionQueued(options) {
  const keys = freeInferenceKeys();
  let lastError;
  for (let attempt = 0; attempt < Math.max(1, keys.length); attempt++) {
    const keyIndex = activeKeyIndex(keys);
    let emitted = false;
    try {
      return await streamCompletionAttempt({
        ...options, keyIndex,
        onToken: (token) => { emitted = true; options.onToken?.(token); },
        onReasoning: (token) => { emitted = true; options.onReasoning?.(token); },
        onEmit: () => { emitted = true; }
      });
    } catch (error) {
      lastError = error;
      // Model rejected the reasoning effort: retry one level lower
      // (same account, nothing emitted yet) instead of failing the run.
      if (!emitted && !options.signal?.aborted && isReasoningRejection(error)) {
        const lower = downgradeReasoningLevel(options.reasoningLevel);
        if (lower) {
          console.warn(`Reasoning effort ${options.reasoningLevel} rejected; retrying at ${lower}.`);
          return streamCompletionQueued({ ...options, reasoningLevel: lower });
        }
        if (options.reasoningLevel) {
          console.warn('Reasoning effort rejected; retrying without reasoning_effort.');
          return streamCompletionQueued({ ...options, reasoningLevel: null });
        }
      }
      // Never retry after tokens/tool calls streamed: that would duplicate
      // output. Rollover applies to auth/quota/rate-limit failures, which
      // happen before any content.
      if (emitted || options.signal?.aborted || !isRolloverError(error)
        || rolloverKey(keyIndex, error, keys) < 0) throw error;
      console.warn(`FreeInference account ${keyIndex + 1} failed; rolled over to account ${activeKeyIndex(keys) + 1}.`);
    }
  }
  throw lastError;
}

async function streamCompletionAttempt({ model, messages, tools, responseFormat, signal, onToken, onReasoning, onEmit, reasoningLevel, cacheScope, keyIndex }) {
  const client = getClient(keyIndex);
  // Fixed parameter/key order and canonical messages/tools every request:
  // the prompt prefix (system + tools + history) must be byte-identical
  // to the previous step for FreeInference cached input to hit.
  const params = { model, messages: canonicalMessages(messages) };
  if (tools?.length) {
    params.tools = canonicalTools(tools);
    params.tool_choice = 'auto';
    params.parallel_tool_calls = true;
  }
  if (responseFormat) params.response_format = responseFormat;
  const effort = normaliseReasoningLevel(reasoningLevel);
  if (effort) params.reasoning_effort = effort;
  params.max_tokens = maxTokensForReasoning(effort);
  params.stream = true;
  params.stream_options = { include_usage: true };
  // Session affinity: stable per conversation+role so sequential steps
  // route to the replica holding this prefix in its KV/radix cache.
  // Executor, reviewer and each subagent get separate scopes so their
  // different prefixes do not evict each other on one replica.
  const affinity = cacheScope ? `agentforge:${cacheScope}` : null;
  if (affinity) params.prompt_cache_key = affinity;
  const serialized = JSON.stringify({ model, messages: params.messages, tools: params.tools || null, reasoning: params.reasoning_effort || null });
  const prefixHash = createHash('sha256').update(serialized).digest('hex').slice(0, 16);
  const previousSerialized = cacheScope ? lastRequestByScope.get(cacheScope) : null;
  const debug = previousSerialized
    ? { prefix_hash: prefixHash, cache_scope: cacheScope, ...prefixDebug(previousSerialized, serialized) }
    : { prefix_hash: prefixHash, cache_scope: cacheScope || null, first_in_scope: true };
  if (cacheScope) lastRequestByScope.set(cacheScope, serialized);
  const stream = await client.chat.completions.create(params, {
    signal,
    ...(affinity ? { headers: { 'x-session-affinity': affinity, 'x-opencode-session': affinity, 'x-opencode-project': 'global' } } : {})
  });
  let content = '';
  let reasoningContent = '';
  const calls = new Map();
  let finishReason = null;
  let usage = null;
  for await (const part of stream) {
    if (part.usage) usage = part.usage;
    const choice = part.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    // Providers name this differently: reasoning_content (DeepSeek/GLM
    // via FreeInference), reasoning or thinking elsewhere. Take the
    // first present so a delta carrying two aliases is not doubled.
    const reasoningDelta = [delta.reasoning_content, delta.reasoning, delta.thinking]
      .find((value) => typeof value === 'string' && value);
    if (reasoningDelta) {
      reasoningContent += reasoningDelta;
      onReasoning?.(reasoningDelta);
      onEmit?.();
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onToken?.(delta.content);
    }
    for (const item of delta.tool_calls || []) {
      const current = calls.get(item.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (item.id) current.id += item.id;
      if (item.function?.name) current.function.name += item.function.name;
      if (item.function?.arguments) current.function.arguments += item.function.arguments;
      calls.set(item.index, current); onEmit?.();
    }
  }
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? null;
  return {
    content,
    reasoningContent,
    cacheDebug: debug,
    toolCalls: [...calls.values()].map(canonicalToolCall),
    finishReason,
    usage: usage ? {
      prompt_tokens: usage.prompt_tokens ?? null,
      completion_tokens: usage.completion_tokens ?? null,
      cached_tokens: cachedTokens,
      cached_share: usage.prompt_tokens && cachedTokens !== null
        ? Math.round((cachedTokens / usage.prompt_tokens) * 1000) / 10 : null,
      cost_usd: usage.cost_usd ?? usage.cost ?? null,
      ...debug
    } : null
  };
}

// The whole streamed request (not just its start) holds the single queue
// slot, so FreeInference never sees two concurrent requests from AgentForge.
async function streamCompletion(options) {
  return enqueueFreeInference(
    (signal) => streamCompletionQueued({ ...options, signal }),
    { signal: options.signal }
  );
}

function loadConversationMessages(conversationId, systemPrompt, tools = null) {
  // Append-only history: never a sliding window (dropping old messages
  // shifts the prefix and cached input collapses). Above the compaction
  // threshold (default 350k tokens) the older prefix is folded into a
  // deterministic summary once and checkpointed in the DB, so every later
  // load reproduces the exact same compacted prefix bytes.
  const checkpoint = getContextCompaction(conversationId);
  const rows = checkpoint
    ? getMessagesAfter(conversationId, checkpoint.through_seq)
    : getAllMessages(conversationId);
  const history = [
    ...(checkpoint ? [{ role: 'user', content: checkpoint.summary }] : []),
    ...decodeMessages(rows)
  ];
  const overheadTokens = estimateTokens(systemPrompt) + (tools ? estimateTokens(canonicalTools(tools)) : 0);
  const result = compactHistory(history, {
    overheadTokens,
    thresholdTokens: compactionThresholdTokens()
  });
  if (result.compacted) {
    // result.cut counts history entries; the checkpoint summary itself is
    // entry 0 when present, so map back to the last compacted DB row.
    const rowCut = result.cut - (checkpoint ? 1 : 0);
    const throughSeq = rowCut > 0 ? rows[rowCut - 1].seq : checkpoint.through_seq;
    setContextCompaction(conversationId, result.summary, throughSeq);
  }
  return [{ role: 'system', content: systemPrompt }, ...result.messages];
}

function setStatus(runId, status, extra = {}) {
  updateRun(runId, { status, updated_at: new Date().toISOString(), ...extra });
  emitEvent(runId, 'status', { status, ...extra });
}

function currentStatus(runId) {
  return getRun(runId)?.status || 'cancelled';
}

function clearPausedDeadline(runId) {
  const timer = pausedDeadlineTimers.get(runId);
  if (timer) clearTimeout(timer);
  pausedDeadlineTimers.delete(runId);
}

function monitorPausedDeadline(runId) {
  clearPausedDeadline(runId);
  const run = getRun(runId);
  if (!run || run.mode !== 'persistent' || run.status !== 'paused' || !run.expires_at) return;
  const remaining = new Date(run.expires_at).getTime() - Date.now();
  if (remaining <= 0) {
    setStatus(runId, 'completed', { ended_at: new Date().toISOString() });
    emitEvent(runId, 'complete', { reason: 'The configured deadline elapsed while the task was paused.' });
    return;
  }
  const timer = setTimeout(() => monitorPausedDeadline(runId), remaining);
  timer.unref?.();
  pausedDeadlineTimers.set(runId, timer);
}

async function waitWhilePaused(runId, signal) {
  while (currentStatus(runId) === 'paused' && !signal.aborted) {
    const run = getRun(runId);
    if (run?.conversation_id) {
      await pauseConversationSandbox(run.conversation_id).catch((error) => {
        emitEvent(runId, 'sandbox_pause_error', { message: error instanceof Error ? error.message : 'Could not pause Daytona workspace.' });
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return !signal.aborted && !['cancelled', 'failed', 'completed'].includes(currentStatus(runId));
}

const subagentSystemPrompt = `You are a focused AgentForge subagent. Complete only the task assigned by the parent agent. You share the parent's persistent Daytona sandbox, /workspace filesystem, shell session and Git state. Inspect existing files before editing and avoid overwriting unrelated work. Use tools to make and verify concrete progress. You cannot create or delegate to other agents. Return a concise summary with files changed, checks run and any remaining issues.`;
const subagentTools = TOOL_DEFINITIONS.filter((tool) => !['spawn_subagent', 'update_todo'].includes(tool.function?.name));

async function runSubagent(run, task, model, signal, environment, parentToolCallId) {
  const subagentId = randomUUID();
  const messages = [
    { role: 'system', content: subagentSystemPrompt },
    { role: 'user', content: task }
  ];
  let toolCallCount = 0;
  emitEvent(run.id, 'subagent_start', { subagent_id: subagentId, parent_tool_call_id: parentToolCallId, task, model });

  try {
    for (let step = 0; step < subagentToolLimit; step += 1) {
      // Yield the whole segment before this invocation's subrequest
      // budget runs out mid-tool (see subrequest-budget.js).
      assertSubrequestBudget();
      if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) throw new Error('Subagent cancelled because the parent run stopped.');
      if (!(await waitWhilePaused(run.id, signal))) throw new Error('Subagent paused or cancelled with its parent run.');
      const result = await streamCompletion({
        model,
        messages,
        reasoningLevel: run.reasoning_level,
        tools: subagentTools,
        cacheScope: `subagent:${subagentId}`,
        signal,
        onToken: (token) => emitEvent(run.id, 'subagent_token', { subagent_id: subagentId, token, model }),
        onReasoning: (token) => emitEvent(run.id, 'subagent_reasoning_token', { subagent_id: subagentId, token, model })
      });
      messages.push(canonicalMessage({ role: 'assistant', content: result.content || '', reasoning_content: result.reasoningContent || '', ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}) }));
      if (!result.toolCalls.length) {
        const finalText = result.content || 'Subagent finished without a text response.';
        emitEvent(run.id, 'subagent_complete', { subagent_id: subagentId, parent_tool_call_id: parentToolCallId, tool_calls: toolCallCount, result: safeJson(finalText, 6000) });
        return { subagent_id: subagentId, task, result: finalText, tool_calls: toolCallCount, success: true };
      }

      for (const call of result.toolCalls) {
        toolCallCount += 1;
        if (toolCallCount > subagentToolLimit) throw new Error(`Subagent reached its tool-call limit of ${subagentToolLimit}.`);
        const toolName = call.function?.name || 'unknown';
        let args;
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = null; }
        const eventId = `subagent-${subagentId}-${call.id || toolCallCount}`;
        emitEvent(run.id, 'tool_start', {
          id: eventId, name: toolName, arguments: args ?? call.function?.arguments ?? '',
          model, subagent_id: subagentId, subagent_task: task
        });
        const started = Date.now();
        let output;
        try {
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments were not a valid JSON object.');
          output = await executeTool(toolName, args, signal, (chunk) => emitEvent(run.id, 'tool_output', {
            id: eventId, name: toolName, subagent_id: subagentId, ...chunk
          }), environment);
        } catch (error) {
          output = { error: error instanceof Error ? error.message : 'Subagent tool execution failed.' };
        }
        const outputText = safeJson(output);
        messages.push(canonicalMessage({ role: 'tool', tool_call_id: call.id, name: toolName, content: outputText }));
        emitEvent(run.id, 'tool_end', {
          id: eventId, name: toolName, duration_ms: Date.now() - started,
          output: outputText, success: !output?.error, subagent_id: subagentId
        });
      }
    }
    throw new Error(`Subagent reached its tool-call limit of ${subagentToolLimit} without completing.`);
  } catch (error) {
    emitEvent(run.id, 'subagent_error', {
      subagent_id: subagentId,
      parent_tool_call_id: parentToolCallId,
      message: error instanceof Error ? error.message : 'Subagent failed.'
    });
    throw error;
  }
}

async function executeAgentTurn(run, signal, cycle = 1) {
  const toolLimit = run.mode === 'persistent' ? persistentToolCalls : maxToolCalls;
  const model = run.executor_model;
  const stats = { toolCalls: 0, lastContent: '' };
  if (!(await waitWhilePaused(run.id, signal))) return stats;
  const environment = await getConversationEnvironment(run.conversation_id);
  let toolCallCount = 0;
  let subagentCount = subagentCounts.get(run.id) || 0;
  const messages = loadConversationMessages(run.conversation_id, agentSystemPrompt, TOOL_DEFINITIONS);
  for (let step = 0; step < toolLimit; step += 1) {
    // Step boundary = history persisted, safe to yield this Worker
    // invocation and resume via alarm with a fresh subrequest budget.
    assertSubrequestBudget();
    if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) return stats;
    if (!(await waitWhilePaused(run.id, signal))) return stats;
    emitEvent(run.id, 'model_start', { model, cycle, step: step + 1, segment: `${cycle}:${step + 1}` });
    const result = await streamCompletion({
      model,
      messages,
      reasoningLevel: run.reasoning_level,
      tools: TOOL_DEFINITIONS,
      cacheScope: `executor:${run.conversation_id}:${model}`,
      signal,
      onToken: (token) => emitEvent(run.id, 'token', { token, model, cycle, segment: `${cycle}:${step + 1}` }),
      onReasoning: (token) => emitEvent(run.id, 'reasoning_token', { token, model, cycle, segment: `${cycle}:${step + 1}` })
    });
    if (result.usage) emitEvent(run.id, 'model_usage', { model, cycle, step: step + 1, ...result.usage });
    appendMessage({
      conversationId: run.conversation_id,
      runId: run.id,
      role: 'assistant',
      content: result.content,
      metadata: (result.toolCalls.length || result.reasoningContent)
        ? { ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}), ...(result.reasoningContent ? { reasoning_content: result.reasoningContent } : {}) }
        : null
    });
    messages.push(canonicalMessage({
      role: 'assistant',
      content: result.content,
      reasoning_content: result.reasoningContent || '',
      ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {})
    }));
    stats.lastContent = result.content || '';
    if (!result.toolCalls.length) {
      stats.toolCalls = toolCallCount;
      emitEvent(run.id, 'assistant_message', { content: result.content, model, cycle, segment: `${cycle}:${step + 1}` });
      return stats;
    }

      // Subagents in one step run in parallel (panel shows them side by
    // side); FreeInference model calls still serialize through the
    // 1-concurrent queue and shell commands through the session queue.
    const executeCall = async (call) => {
      const toolName = call.function?.name || 'unknown';
      let args;
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = null; }
      emitEvent(run.id, 'tool_start', {
        id: call.id, name: toolName,
        arguments: args ?? call.function?.arguments ?? '', model, cycle
      });
      const started = Date.now();
      let output;
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments were not a valid JSON object.');
        if (toolName === 'update_todo') {
          const todos = normaliseTodos(args.todos);
          if (!todos) throw new Error('update_todo needs a non-empty todos array.');
          updateRun(run.id, { todo_json: JSON.stringify(todos), updated_at: new Date().toISOString() });
          emitEvent(run.id, 'todo_update', { todos });
          output = { ok: true, todos };
        } else if (toolName === 'spawn_subagent') {
          if (subagentCount >= maxSubagents) throw new Error(`A run can create at most ${maxSubagents} subagents.`);
          const task = String(args.task || '').trim();
          if (!task || task.length > 12000) throw new Error('Subagent task must be between 1 and 12,000 characters.');
          const requestedModel = args.model ? String(args.model).trim() : model;
          if (!/^[a-zA-Z0-9._:/-]+$/.test(requestedModel) || requestedModel.length > 160) throw new Error('Invalid subagent model ID.');
          subagentCount += 1;
          subagentCounts.set(run.id, subagentCount);
          output = await runSubagent(run, task, requestedModel, signal, environment, call.id);
        } else {
          output = await executeTool(toolName, args, signal, (chunk) => emitEvent(run.id, 'tool_output', { id: call.id, name: toolName, ...chunk }), environment);
        }
      } catch (error) {
        if (isSegmentYield(error) && toolName !== 'spawn_subagent') throw error;
        // A yielded subagent becomes a tool result so history stays
        // valid; the parent yields at its next step boundary and the
        // model can respawn the subagent in the fresh segment.
        output = { error: isSegmentYield(error)
          ? 'Subagent paused: Worker subrequest segment budget reached. It will be respawned after the run resumes in a fresh invocation; do not retry in this segment.'
          : error instanceof Error ? error.message : 'Tool execution failed.' };
      }
      const outputText = safeJson(output);
      emitEvent(run.id, 'tool_end', {
        id: call.id, name: toolName, duration_ms: Date.now() - started,
        output: outputText, success: !output?.error
      });
      return { toolName, outputText };
    };

    const spawnCalls = result.toolCalls.filter((call) => call.function?.name === 'spawn_subagent');
    const spawnResults = new Map();
    if (spawnCalls.length > 1) {
      const settled = await Promise.all(spawnCalls.map(async (call) => [call.id, await executeCall(call)]));
      for (const [id, value] of settled) spawnResults.set(id, value);
    }

    for (const call of result.toolCalls) {
      if (toolCallCount >= toolLimit) {
        emitEvent(run.id, 'limit', { message: `Reached the per-cycle limit of ${toolLimit} tool calls; continuing next cycle.` });
        stats.toolCalls = toolCallCount;
        return stats;
      }
      toolCallCount += 1;
      stats.toolCalls = toolCallCount;
      if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) return stats;
      if (!(await waitWhilePaused(run.id, signal))) return stats;
      const { toolName, outputText } = spawnResults.get(call.id) || await executeCall(call);
      appendMessage({
        conversationId: run.conversation_id,
        runId: run.id,
        role: 'tool',
        content: outputText,
        metadata: { tool_call_id: call.id, name: toolName }
      });
      messages.push(canonicalMessage({ role: 'tool', tool_call_id: call.id, name: toolName, content: outputText }));
    }
  }
  emitEvent(run.id, 'limit', { message: `Reached the per-cycle limit of ${toolLimit} tool calls; continuing next cycle.` });
  stats.toolCalls = toolCallCount;
  return stats;
}

async function runChat(run, signal) {
  const messages = loadConversationMessages(run.conversation_id, chatSystemPrompt).filter((message, index) =>
    index === 0 || (['user', 'assistant'].includes(message.role) && !message.tool_calls && typeof message.content === 'string' && message.content.trim().length > 0)
  );
  const result = await streamCompletion({
    model: run.executor_model,
    messages,
    reasoningLevel: run.reasoning_level,
    cacheScope: `chat:${run.conversation_id}:${run.executor_model}`,
    signal,
    onToken: (token) => emitEvent(run.id, 'token', { token, model: run.executor_model, segment: 'chat' }),
    onReasoning: (token) => emitEvent(run.id, 'reasoning_token', { token, model: run.executor_model, segment: 'chat' })
  });
  if (result.usage) emitEvent(run.id, 'model_usage', { model: run.executor_model, ...result.usage });
  appendMessage({
    conversationId: run.conversation_id, runId: run.id, role: 'assistant', content: result.content,
    metadata: result.reasoningContent ? { reasoning_content: result.reasoningContent } : null
  });
  emitEvent(run.id, 'assistant_message', { content: result.content, model: run.executor_model });
}

// Reviewer context is append-only per run: system + goal once, then only
// the new evidence since the last review is appended. Rebuilding a
// sliced "recent messages" prompt each cycle shifted the prefix and
// destroyed cached input for the reviewer model too.
const reviewerContexts = new Map();

async function reviewPersistentWork(run, signal) {
  let context = reviewerContexts.get(run.id);
  if (!context) {
    context = {
      lastSeq: 0,
      messages: [
        { role: 'system', content: persistentReviewerPrompt },
        {
          role: 'user',
          content: `Goal: ${run.prompt}\n\nDeadline: ${run.expires_at}\n\nReview the work and evidence appended below. Decide whether the goal is complete or the executor should continue. Tool outputs include real command/test results.`
        }
      ]
    };
    reviewerContexts.set(run.id, context);
  }
  const delta = getMessagesAfter(run.conversation_id, context.lastSeq);
  if (delta.length) {
    context.lastSeq = delta[delta.length - 1].seq;
    const evidence = delta.map((item) => ({
      role: item.role,
      content: String(item.content || '').slice(0, 3000)
    }));
    context.messages.push({
      role: 'user',
      content: `New evidence since last review:\n${safeJson(evidence, 30000)}`
    });
  }
  const compacted = compactHistory(context.messages.slice(1), {
    overheadTokens: estimateTokens(persistentReviewerPrompt),
    thresholdTokens: compactionThresholdTokens()
  });
  if (compacted.compacted) {
    context.messages = [context.messages[0], ...compacted.messages];
  }
  const result = await streamCompletion({
    model: run.reviewer_model,
    reasoningLevel: run.reasoning_level,
    cacheScope: `reviewer:${run.id}:${run.reviewer_model}`,
    messages: context.messages,
    responseFormat: { type: 'json_object' },
    signal,
    onReasoning: (token) => emitEvent(run.id, 'reasoning_token', { token, model: run.reviewer_model, reviewer: true, segment: `review:${run.iteration || 1}` })
  });
  if (result.usage) emitEvent(run.id, 'model_usage', { model: run.reviewer_model, reviewer: true, ...result.usage });
  let parsed;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    parsed = {
      status: 'continue',
      findings: ['The supervisor response was not valid JSON; continuing with a verification pass.'],
      next_instruction: 'Inspect the work completed so far, run appropriate tests, identify remaining gaps against the original goal, and implement the highest-priority missing items.'
    };
  }
  const findings = Array.isArray(parsed.findings) ? parsed.findings.slice(0, 12).map(String) : [];
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
    ? Math.max(0, Math.min(1, parsed.confidence)) : null;
  // Stop when the supervisor says complete. Requiring empty findings +
  // >=0.8 confidence made runs keep going after completion (findings are
  // often just notes). Only a clearly low-confidence claim continues.
  const verifiedComplete = parsed.status === 'complete' && (confidence === null || confidence >= 0.5);
  return {
    reasoning_content: result.reasoningContent || '',
    status: verifiedComplete ? 'complete' : 'continue',
    findings,
    next_instruction: typeof parsed.next_instruction === 'string' ? parsed.next_instruction : '',
    confidence
  };
}

async function sleepWithControl(runId, seconds, signal) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until && !signal.aborted) {
    if (!await waitWhilePaused(runId, signal)) return false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return !signal.aborted && !['cancelled', 'failed'].includes(currentStatus(runId));
}

async function runPersistent(initialRun, signal) {
  let run = getRun(initialRun.id);
  const hardEnd = new Date(run.expires_at || Date.now() + maxPersistentHours * 3600000).getTime();
  const maximumEnd = Date.now() + maxPersistentHours * 3600000;
  const deadline = Math.min(hardEnd, maximumEnd);
  let cycle = Number(run.iteration || 0);
  emitEvent(run.id, 'persistent_started', {
    executor_model: run.executor_model,
    reviewer_model: run.reviewer_model,
    expires_at: new Date(deadline).toISOString()
  });

  while (Date.now() < deadline && !signal.aborted) {
    if (!await waitWhilePaused(run.id, signal)) return;
    run = getRun(run.id);
    if (!run || ['cancelled', 'failed', 'completed'].includes(run.status)) return;
    cycle += 1;
    updateRun(run.id, { iteration: cycle, updated_at: new Date().toISOString() });
    emitEvent(run.id, 'round', { iteration: cycle, executor_model: run.executor_model, reviewer_model: run.reviewer_model });

    appendMessage({
      conversationId: run.conversation_id,
      runId: run.id,
      role: 'user',
      content: `Persistent cycle ${cycle}. Continue working toward the original goal and the latest supervisor directive below. Make concrete progress, verify it with tools, and do not repeat completed work.`
    });
    await executeAgentTurn({ ...run, iteration: cycle }, signal, cycle);
    if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) return;
    if (!await waitWhilePaused(run.id, signal)) return;


    emitEvent(run.id, 'review_start', { model: run.reviewer_model, iteration: cycle });
    const review = await reviewPersistentWork(run, signal);
    emitEvent(run.id, 'review', { ...review, model: run.reviewer_model, iteration: cycle });
    if (review.status === 'complete') {
      setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
      emitEvent(run.id, 'complete', { reason: 'The supervisor verified that the goal is complete.' });
      return;
    }

    appendMessage({
      conversationId: run.conversation_id,
      runId: run.id,
      role: 'user',
      content: `Supervisor review after cycle ${cycle}:
Findings: ${(review.findings || []).join('; ') || 'None'}
Next instruction: ${review.next_instruction || 'Continue toward the goal and verify progress.'}`
    });
    // No pause between cycles: the run is still active, and stopping
    // the sandbox here is what left the next cycle facing a stopped
    // sandbox / unresolved container IP. Idle auto-pause only applies
    // once no run or tool is active; the sandbox pauses when the run
    // finishes or is paused by the user.
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    emitEvent(run.id, 'persistent_wait', { seconds: Math.min(reviewIntervalSeconds, remaining), remaining_seconds: remaining });
    if (reviewIntervalSeconds > 0 && remaining > 0 && !await sleepWithControl(run.id, Math.min(reviewIntervalSeconds, remaining), signal)) return;
  }

  if (!signal.aborted && !['cancelled', 'failed'].includes(currentStatus(run.id))) {
    setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
    emitEvent(run.id, 'complete', { reason: 'The configured persistent-work deadline was reached.' });
  }
}

async function generatePlan(run, signal) {
  const messages = loadConversationMessages(run.conversation_id, agentSystemPrompt, TOOL_DEFINITIONS);
  messages.push({ role: 'user', content: 'PLAN MODE: Do not use any tools yet. Reply with a short numbered plan (5-12 steps) for completing the task above, including verification steps. Numbered list only.' });
  const result = await streamCompletion({
    model: run.executor_model, messages, reasoningLevel: run.reasoning_level,
    cacheScope: `plan:${run.conversation_id}:${run.executor_model}`, signal,
    onToken: (token) => emitEvent(run.id, 'token', { token, model: run.executor_model, segment: 'plan' }),
    onReasoning: (token) => emitEvent(run.id, 'reasoning_token', { token, model: run.executor_model, segment: 'plan' })
  });
  if (result.usage) emitEvent(run.id, 'model_usage', { model: run.executor_model, plan: true, ...result.usage });
  const planText = result.content.trim();
  const steps = parsePlanSteps(planText);
  const todos = steps.map((title) => ({ title, status: 'pending' }));
  updateRun(run.id, {
    plan_text: planText, todo_json: JSON.stringify(todos),
    status: 'awaiting_approval', updated_at: new Date().toISOString()
  });
  appendMessage({
    conversationId: run.conversation_id, runId: run.id, role: 'assistant', content: planText,
    metadata: result.reasoningContent ? { reasoning_content: result.reasoningContent } : null
  });
  emitEvent(run.id, 'plan', { plan: planText, steps });
  emitEvent(run.id, 'todo_update', { todos });
  emitEvent(run.id, 'status', { status: 'awaiting_approval' });
}

async function performRun(run, signal) {
  const startedAt = run.started_at || new Date().toISOString();
  updateRun(run.id, { status: 'running', started_at: startedAt, updated_at: new Date().toISOString() });
  emitEvent(run.id, 'status', { status: 'running', mode: run.mode });
  let segmentYielded = false;
  try {
    if (run.plan_mode && !run.plan_approved && run.mode !== 'chat') {
      await generatePlan(run, signal);
      return;
    }
    if (run.mode === 'chat') await runChat(run, signal);
    else if (run.mode === 'persistent') await runPersistent(run, signal);
    else await executeAgentTurn(run, signal, 1);

    const latest = getRun(run.id);
    if (latest && ['running', 'queued'].includes(latest.status)) {
      setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
    }
    if (run.mode === 'persistent' && getRun(run.id)?.status === 'completed') {
      emitEvent(run.id, 'notification', { kind: 'persistent_complete', title: 'Persistent run finished', message: run.prompt.slice(0, 140) });
    }
  } catch (error) {
    if (isSegmentYield(error)) {
      // Not a failure: stay 'running', keep the sandbox up, and let the
      // DO alarm resume this run in a fresh invocation (fresh
      // subrequest budget) within seconds.
      segmentYielded = true;
      updateRun(run.id, { status: 'running', updated_at: new Date().toISOString() });
      emitEvent(run.id, 'segment_yield', { used: error.used, limit: error.limit, message: 'Continuing in a fresh Worker invocation (subrequest budget).' });
      try { globalThis.__AGENTFORGE_SCHEDULE_ALARM__?.(1000); } catch { /* watchdog alarm still covers it */ }
      return;
    }
    if (signal.aborted || currentStatus(run.id) === 'cancelled') return;
    const statusCode = error?.statusCode ?? error?.status ?? error?.response?.status;
    const message = statusCode === 401
      ? 'Provider authentication failed (HTTP 401). FreeInference rejected FREEINFERENCE_API_KEY; check that the key is valid and active.'
      : statusCode === 403
        ? 'Provider access denied (HTTP 403). Check the model permissions and account access for this FreeInference key.'
        : error instanceof Error ? error.message : 'Agent run failed.';
    updateRun(run.id, { status: 'failed', error: message, ended_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    if (error?.code === 'SANDBOX_LIMIT_REACHED') {
      emitEvent(run.id, 'notification', {
        kind: 'sandbox_limit',
        title: 'Sandbox limit reached',
        message: `${error.count}/${error.max} sandboxes exist. Delete one in Environments, then try again.`,
        count: error.count, max: error.max, environments: error.environments || []
      });
    } else if (run.mode === 'persistent') {
      emitEvent(run.id, 'notification', { kind: 'persistent_failed', title: 'Persistent run failed', message: message.slice(0, 200) });
    }
    emitEvent(run.id, 'error', { message, code: error?.code || null });
    emitEvent(run.id, 'status', { status: 'failed', error: message });
  } finally {
    if (run.mode !== 'chat' && !segmentYielded) {
      if (currentStatus(run.id) === 'cancelled') await terminateConversationCommands(run.conversation_id);
      try {
        const state = await pauseConversationSandbox(run.conversation_id);
        if (state.paused) emitEvent(run.id, 'sandbox_paused', { reason: 'run_finished', state: state.state });
      } catch (error) {
        emitEvent(run.id, 'sandbox_pause_error', { message: error instanceof Error ? error.message : 'Could not pause Daytona workspace.' });
      }
      subagentCounts.delete(run.id);
      reviewerContexts.delete(run.id);
    }
  }
}

const activeRunPromises = new Map();

export function startBackgroundRun(runId) {
  if (activeRuns.has(runId)) return false;
  const run = getRun(runId);
  if (!run) return false;
  const controller = new AbortController();
  activeRuns.set(runId, controller);
  const promise = performRun(run, controller.signal)
    .catch((error) => console.error('Background run failed:', error?.message || error))
    .finally(() => { activeRuns.delete(runId); activeRunPromises.delete(runId); });
  activeRunPromises.set(runId, promise);
  return true;
}

// Promise for the in-flight segment of a run (alarm waitUntil), or null.
export function activeRunPromise(runId) {
  return activeRunPromises.get(runId) || null;
}

export function isRunActive(runId) {
  return activeRuns.has(runId);
}

export async function controlRun(runId, action) {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found.');
  if (action === 'pause') {
    if (run.mode !== 'persistent') throw new Error('Only persistent runs can be paused.');
    if (!['running', 'queued'].includes(run.status)) throw new Error('Run is not active.');
    setStatus(runId, 'paused');
    monitorPausedDeadline(runId);
    return getRun(runId);
  }
  if (action === 'resume') {
    if (run.mode !== 'persistent' || run.status !== 'paused') throw new Error('Run is not paused.');
    await getConversationEnvironment(run.conversation_id);
    clearPausedDeadline(runId);
    updateRun(runId, { status: 'running', updated_at: new Date().toISOString() });
    emitEvent(runId, 'status', { status: 'running' });
    if (!activeRuns.has(runId)) startBackgroundRun(runId);
    return getRun(runId);
  }
  if (action === 'approve_plan') {
    if (run.status !== 'awaiting_approval') throw new Error('Run is not awaiting plan approval.');
    updateRun(runId, { plan_approved: 1, status: 'running', updated_at: new Date().toISOString() });
    appendMessage({
      conversationId: run.conversation_id, runId: run.id, role: 'user',
      content: `[Plan approved by user — execute this plan now, updating the todo checklist as you go]\n${run.plan_text || ''}`
    });
    emitEvent(runId, 'status', { status: 'running' });
    if (!activeRuns.has(runId)) startBackgroundRun(runId);
    return getRun(runId);
  }
  if (action === 'reject_plan') {
    if (run.status !== 'awaiting_approval') throw new Error('Run is not awaiting plan approval.');
    updateRun(runId, { status: 'cancelled', ended_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    emitEvent(runId, 'status', { status: 'cancelled' });
    emitEvent(runId, 'complete', { reason: 'Plan rejected by the user.' });
    return getRun(runId);
  }
  if (action === 'stop') {
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    clearPausedDeadline(runId);
    updateRun(runId, { status: 'cancelled', ended_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    activeRuns.get(runId)?.abort();
    emitEvent(runId, 'status', { status: 'cancelled' });
    emitEvent(runId, 'complete', { reason: 'Stopped by the user.' });
    return getRun(runId);
  }
  throw new Error('Unknown run action.');
}

export function restartPersistentRuns(getActivePersistentRuns) {
  for (const run of getActivePersistentRuns()) {
    if (run.expires_at && new Date(run.expires_at).getTime() <= Date.now()) {
      clearPausedDeadline(run.id);
      setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
      emitEvent(run.id, 'complete', { reason: 'Deadline passed while the service was offline.' });
    } else if (run.status === 'paused') {
      monitorPausedDeadline(run.id);
      void pauseConversationSandbox(run.conversation_id).catch((error) => console.warn('Could not pause recovered Daytona workspace:', error?.message || error));
      emitEvent(run.id, 'recovered', { message: 'Paused persistent run restored; its original deadline remains in effect.' });
    } else {
      emitEvent(run.id, 'recovered', { message: 'Persistent run resumed after backend restart.' });
      startBackgroundRun(run.id);
    }
  }
}

export const cycleBudgetInfo = budgets;
export const defaults = {
  chat: process.env.DEFAULT_CHAT_MODEL || 'glm-5.3-flash',
  agent: process.env.DEFAULT_AGENT_MODEL || 'deepseek-v4-flash',
  persistentExecutor: process.env.PERSISTENT_EXECUTOR_MODEL || 'deepseek-v4-flash',
  persistentReviewer: process.env.PERSISTENT_REVIEWER_MODEL || 'glm-5.3-flash',
  maxPersistentHours
};
