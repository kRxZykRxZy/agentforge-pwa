// Pure helpers for plan mode, todo checklist, usage aggregation and
// sandbox resource parsing (unit-tested, no DB/Daytona imports).

export function parsePlanSteps(planText) {
  const steps = [];
  for (const line of String(planText || '').split('\n')) {
    const match = line.match(/^\s*(?:\d+[.)]|[-*])\s+(?:\[[ xX]\]\s*)?(.{3,200})$/);
    if (match) steps.push(match[1].trim().replace(/\*\*/g, ''));
    if (steps.length >= 20) break;
  }
  return steps;
}

export function normaliseTodos(input) {
  if (!Array.isArray(input)) return null;
  const todos = input.slice(0, 30).map((item) => ({
    title: String(item?.title || item?.text || '').trim().slice(0, 200),
    status: ['pending', 'in_progress', 'done'].includes(item?.status) ? item.status : 'pending'
  })).filter((item) => item.title);
  return todos.length ? todos : null;
}

export function aggregateUsage(events) {
  const totals = {
    calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0,
    costUsd: 0, cachedShare: null, byModel: {}
  };
  for (const event of events || []) {
    const prompt = Number(event.prompt_tokens) || 0;
    const completion = Number(event.completion_tokens) || 0;
    const cached = Number(event.cached_tokens) || 0;
    const cost = Number(event.cost_usd) || 0;
    totals.calls += 1;
    totals.promptTokens += prompt;
    totals.completionTokens += completion;
    totals.cachedTokens += cached;
    totals.costUsd += cost;
    const model = String(event.model || 'unknown');
    const bucket = totals.byModel[model] ||= { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 };
    bucket.calls += 1; bucket.promptTokens += prompt; bucket.completionTokens += completion;
    bucket.cachedTokens += cached; bucket.costUsd += cost;
  }
  totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
  for (const bucket of Object.values(totals.byModel)) bucket.costUsd = Math.round(bucket.costUsd * 1e6) / 1e6;
  totals.cachedShare = totals.promptTokens
    ? Math.round((totals.cachedTokens / totals.promptTokens) * 1000) / 10 : null;
  return totals;
}

// Parse `loadavg; free -m; df -Pk /workspace; nproc` style output lines
// emitted by getSandboxResources with explicit markers.
export function parseSandboxResources(text) {
  const get = (key) => {
    const match = String(text || '').match(new RegExp(`^${key}=(.*)$`, 'm'));
    return match ? match[1].trim() : '';
  };
  const load1 = Number(get('LOAD').split(/\s+/)[0]) || 0;
  const cores = Math.max(1, Number(get('CORES')) || 1);
  const mem = get('MEM').split(/\s+/).map(Number);
  const disk = get('DISK').split(/\s+/).map(Number);
  return {
    cpuLoadPercent: Math.min(100, Math.round((load1 / cores) * 1000) / 10),
    load1, cores,
    ramUsedMb: mem[0] || 0, ramTotalMb: mem[1] || 0,
    ramPercent: mem[1] ? Math.round((mem[0] / mem[1]) * 1000) / 10 : 0,
    diskUsedMb: disk[0] ? Math.round(disk[0] / 1024) : 0,
    diskTotalMb: disk[1] ? Math.round(disk[1] / 1024) : 0,
    diskPercent: disk[1] ? Math.round((disk[0] / disk[1]) * 1000) / 10 : 0
  };
}
