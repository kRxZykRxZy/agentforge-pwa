import OpenAI from 'openai';
import {
  db, appendMessage, getMessages, getRun, updateRun, emitEvent
} from './db.js';
import { TOOL_DEFINITIONS, executeTool } from './tools.js';

const baseURL = process.env.FREEINFERENCE_BASE_URL || 'https://freeinference.org/v1';
const configuredToolLimit = Number(process.env.MAX_AGENT_TOOL_CALLS ?? 30);
const configuredReviewInterval = Number(process.env.PERSISTENT_REVIEW_INTERVAL_SECONDS ?? 30);
const configuredMaxPersistentHours = Number(process.env.PERSISTENT_MAX_HOURS ?? 24);
const maxToolCalls = Number.isFinite(configuredToolLimit) ? Math.max(1, Math.floor(configuredToolLimit)) : 30;
const reviewIntervalSeconds = Number.isFinite(configuredReviewInterval) ? Math.max(5, Math.floor(configuredReviewInterval)) : 30;
const maxPersistentHours = Number.isFinite(configuredMaxPersistentHours) ? Math.max(1, Math.min(24, Math.floor(configuredMaxPersistentHours))) : 24;
const activeRuns = new Map();
const pausedDeadlineTimers = new Map();

function getClient() {
  const apiKey = process.env.FREEINFERENCE_API_KEY;
  if (!apiKey) throw new Error('FREEINFERENCE_API_KEY is not set in the backend environment.');
  return new OpenAI({ apiKey, baseURL, timeout: 180000, maxRetries: 1 });
}

export async function fetchProviderModels() {
  const client = getClient();
  const result = await client.models.list();
  return (result.data || []).map((model) => ({ id: model.id, owned_by: model.owned_by || null }));
}

const agentSystemPrompt = `You are AgentForge, an autonomous software and research agent working inside a dedicated Docker runner container.

WORKSPACE
- The persistent project workspace is /workspace. Use it as the default working directory.
- You have a real Bash shell, Node.js, npm, Git, Python 3 and common Unix tools through shell_exec.
- You can inspect, create, edit, build, test and run files. Use the dedicated file and Git tools when convenient.
- Use search_web for external web research and current facts; cite result URLs in your final response. Use http_get when you need to inspect a specific URL.
- The shell is isolated in a separate container. It is not the user's host machine. Do not claim to have accessed the host.

WORKING RULES
- First inspect the existing workspace before changing anything. Preserve existing user work.
- Plan substantial tasks, then make concrete changes and run relevant checks.
- Use tools to verify results. Do not claim tests passed unless you ran them and saw a successful exit code.
- Explain failures accurately and continue fixing them when feasible.
- Prefer complete, maintainable implementations over placeholders. Add or update documentation when useful.
- Use JSON arguments that conform exactly to each tool schema. Never wrap arguments in markdown fences.
- Keep tool calls purposeful. Never expose secrets, tokens, environment variables or credential files in responses.
- Ask for clarification only when an essential decision cannot be safely inferred. Otherwise make a reasonable engineering choice and state it.
- When the task is complete, summarise what changed, files touched, tests run and remaining caveats.`;

const chatSystemPrompt = `You are AgentForge, a capable assistant. Answer directly, clearly and accurately. You are in Chat mode: no shell, file, Git or network tools are available. Do not claim to have changed files or executed commands.`;

const persistentReviewerPrompt = `You are the persistent-work supervisor for an autonomous coding/research agent. Your job is to independently review the goal, the executor's latest work and evidence, identify incomplete or weak areas, and direct further useful work. Be critical and specific. Do not merely praise progress.

Return ONLY a JSON object with this exact shape:
{"status":"continue"|"complete","findings":["..."],"next_instruction":"...","confidence":0.0}

Choose complete only when the requested goal is genuinely satisfied, relevant checks have passed, and no meaningful next action remains. Otherwise choose continue and provide a concrete, ordered next instruction. Look for missing edge cases, tests, documentation, integration problems, regressions, runtime behaviour and unverified claims. Do not ask the executor to repeat work that is already evidenced. A persistent run has a user-defined deadline; stop once the goal is actually complete rather than manufacturing pointless work.`;

function decodeMessages(rows) {
  return rows.map((row) => {
    const message = { role: row.role, content: row.content || '' };
    if (row.metadata?.tool_calls) message.tool_calls = row.metadata.tool_calls;
    if (row.metadata?.tool_call_id) message.tool_call_id = row.metadata.tool_call_id;
    if (row.role === 'tool' && row.metadata?.name) message.name = row.metadata.name;
    return message;
  });
}

function safeJson(value, max = 18000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length > max ? `${text.slice(0, max)}\n...[output truncated]` : text;
}

async function streamCompletion({ model, messages, tools, responseFormat, signal, onToken }) {
  const client = getClient();
  const params = { model, messages, stream: true, max_tokens: 4096 };
  if (tools?.length) {
    params.tools = tools;
    params.tool_choice = 'auto';
    params.parallel_tool_calls = true;
    params.parallel_tool_calls = true;
  }
  if (responseFormat) params.response_format = responseFormat;
  const stream = await client.chat.completions.create(params, { signal });
  let content = '';
  const calls = new Map();
  let finishReason = null;
  for await (const part of stream) {
    const choice = part.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onToken?.(delta.content);
    }
    for (const item of delta.tool_calls || []) {
      const current = calls.get(item.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (item.id) current.id += item.id;
      if (item.function?.name) current.function.name += item.function.name;
      if (item.function?.arguments) current.function.arguments += item.function.arguments;
      calls.set(item.index, current);
    }
  }
  return { content, toolCalls: [...calls.values()], finishReason };
}

function loadConversationMessages(conversationId, systemPrompt, limit = 80) {
  const rows = getMessages(conversationId, limit);
  return [{ role: 'system', content: systemPrompt }, ...decodeMessages(rows)];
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
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return !signal.aborted && !['cancelled', 'failed', 'completed'].includes(currentStatus(runId));
}

async function executeAgentTurn(run, signal, cycle = 1) {
  const model = run.executor_model;
  let toolCallCount = 0;
  for (let step = 0; step < maxToolCalls; step += 1) {
    if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) return;
    if (!(await waitWhilePaused(run.id, signal))) return;
    const messages = loadConversationMessages(run.conversation_id, agentSystemPrompt);
    emitEvent(run.id, 'model_start', { model, cycle, step: step + 1 });
    const result = await streamCompletion({
      model,
      messages,
      tools: TOOL_DEFINITIONS,
      signal,
      onToken: (token) => emitEvent(run.id, 'token', { token, model, cycle })
    });

    appendMessage({
      conversationId: run.conversation_id,
      runId: run.id,
      role: 'assistant',
      content: result.content,
      metadata: result.toolCalls.length ? { tool_calls: result.toolCalls } : null
    });

    if (!result.toolCalls.length) {
      emitEvent(run.id, 'assistant_message', { content: result.content, model, cycle });
      return;
    }

    for (const call of result.toolCalls) {
      if (toolCallCount >= maxToolCalls) {
        emitEvent(run.id, 'limit', { message: `Reached the per-turn limit of ${maxToolCalls} tool calls. Ask a follow-up to continue.` });
        return;
      }
      toolCallCount += 1;
      if (signal.aborted || ['cancelled', 'failed'].includes(currentStatus(run.id))) return;
      if (!(await waitWhilePaused(run.id, signal))) return;
      const toolName = call.function?.name || 'unknown';
      let args;
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = null;
      }
      emitEvent(run.id, 'tool_start', {
        id: call.id,
        name: toolName,
        arguments: args ?? call.function?.arguments ?? '',
        model,
        cycle
      });
      const started = Date.now();
      let output;
      try {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments were not a valid JSON object.');
        output = await executeTool(toolName, args, signal, (chunk) => emitEvent(run.id, 'tool_output', { id: call.id, name: toolName, ...chunk }));
      } catch (error) {
        output = { error: error instanceof Error ? error.message : 'Tool execution failed.' };
      }
      const outputText = safeJson(output);
      appendMessage({
        conversationId: run.conversation_id,
        runId: run.id,
        role: 'tool',
        content: outputText,
        metadata: { tool_call_id: call.id, name: toolName }
      });
      emitEvent(run.id, 'tool_end', {
        id: call.id,
        name: toolName,
        duration_ms: Date.now() - started,
        output: outputText,
        success: !output?.error
      });
    }
  }
  emitEvent(run.id, 'limit', { message: `Reached the per-turn limit of ${maxToolCalls} tool calls. Ask a follow-up to continue.` });
}

async function runChat(run, signal) {
  const messages = loadConversationMessages(run.conversation_id, chatSystemPrompt).filter((message, index) =>
    index === 0 || (['user', 'assistant'].includes(message.role) && !message.tool_calls && typeof message.content === 'string' && message.content.trim().length > 0)
  );
  const result = await streamCompletion({
    model: run.executor_model,
    messages,
    signal,
    onToken: (token) => emitEvent(run.id, 'token', { token, model: run.executor_model })
  });
  appendMessage({ conversationId: run.conversation_id, runId: run.id, role: 'assistant', content: result.content });
  emitEvent(run.id, 'assistant_message', { content: result.content, model: run.executor_model });
}

async function reviewPersistentWork(run, signal) {
  const recent = getMessages(run.conversation_id, 55).map((item) => ({
    role: item.role,
    content: (item.content || '').slice(-4500)
  }));
  const messages = [
    { role: 'system', content: persistentReviewerPrompt },
    {
      role: 'user',
      content: `Goal: ${run.prompt}\n\nDeadline: ${run.expires_at}\n\nReview the current work and evidence below. Decide whether the goal is complete or the executor should continue. Tool outputs include real command/test results.\n\nConversation and recent progress:\n${safeJson(recent, 46000)}`
    }
  ];
  const result = await streamCompletion({
    model: run.reviewer_model,
    messages,
    responseFormat: { type: 'json_object' },
    signal
  });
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
  // A completion claim must include high confidence and no outstanding findings.
  const verifiedComplete = parsed.status === 'complete' && confidence !== null && confidence >= 0.8 && findings.length === 0;
  return {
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
      role: 'system',
      content: `Persistent cycle ${cycle}. Continue working toward the original goal. Re-check the current workspace and latest supervisor feedback. Make concrete progress, verify it, and do not repeat completed work.`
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
      role: 'system',
      content: `Supervisor review after cycle ${cycle}:\n${review.findings.map((item) => `- ${item}`).join('\n')}\n\nNext instruction: ${review.next_instruction || 'Continue checking the goal for missing implementation and validation.'}`
    });
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    emitEvent(run.id, 'persistent_wait', { seconds: Math.min(reviewIntervalSeconds, remaining), remaining_seconds: remaining });
    if (remaining > 0 && !await sleepWithControl(run.id, Math.min(reviewIntervalSeconds, remaining), signal)) return;
  }

  if (!signal.aborted && !['cancelled', 'failed'].includes(currentStatus(run.id))) {
    setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
    emitEvent(run.id, 'complete', { reason: 'The configured persistent-work deadline was reached.' });
  }
}

async function performRun(run, signal) {
  const startedAt = run.started_at || new Date().toISOString();
  updateRun(run.id, { status: 'running', started_at: startedAt, updated_at: new Date().toISOString() });
  emitEvent(run.id, 'status', { status: 'running', mode: run.mode });
  try {
    if (run.mode === 'chat') await runChat(run, signal);
    else if (run.mode === 'persistent') await runPersistent(run, signal);
    else await executeAgentTurn(run, signal, 1);

    const latest = getRun(run.id);
    if (latest && ['running', 'queued'].includes(latest.status)) {
      setStatus(run.id, 'completed', { ended_at: new Date().toISOString() });
    }
  } catch (error) {
    if (signal.aborted || currentStatus(run.id) === 'cancelled') return;
    const message = error instanceof Error ? error.message : 'Agent run failed.';
    updateRun(run.id, { status: 'failed', error: message, ended_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    emitEvent(run.id, 'error', { message });
    emitEvent(run.id, 'status', { status: 'failed', error: message });
  }
}

export function startBackgroundRun(runId) {
  if (activeRuns.has(runId)) return false;
  const run = getRun(runId);
  if (!run) return false;
  const controller = new AbortController();
  activeRuns.set(runId, controller);
  performRun(run, controller.signal).finally(() => activeRuns.delete(runId));
  return true;
}

export function controlRun(runId, action) {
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
    clearPausedDeadline(runId);
    updateRun(runId, { status: 'running', updated_at: new Date().toISOString() });
    emitEvent(runId, 'status', { status: 'running' });
    if (!activeRuns.has(runId)) startBackgroundRun(runId);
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
      emitEvent(run.id, 'recovered', { message: 'Paused persistent run restored; its original deadline remains in effect.' });
    } else {
      emitEvent(run.id, 'recovered', { message: 'Persistent run resumed after backend restart.' });
      startBackgroundRun(run.id);
    }
  }
}

export const defaults = {
  chat: process.env.DEFAULT_CHAT_MODEL || 'glm-5.3-flash',
  agent: process.env.DEFAULT_AGENT_MODEL || 'deepseek-v4-flash',
  persistentExecutor: process.env.PERSISTENT_EXECUTOR_MODEL || 'deepseek-v4-flash',
  persistentReviewer: process.env.PERSISTENT_REVIEWER_MODEL || 'glm-5.3-flash',
  maxPersistentHours
};
