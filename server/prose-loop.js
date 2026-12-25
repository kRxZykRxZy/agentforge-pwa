// Detection + recovery for the persistent "announcement, no tool call"
// loop: the executor says what it is about to do, ends its turn without
// calling a tool, the supervisor reviews nothing, waits, and the next
// cycle announces the same thing again. These helpers are pure so the
// behaviour is unit-testable without a model or sandbox.

const FUTURE_INTENT = /\b(i(?:'ll| will| am going to|'m going to| need to| should| plan to)|let me|now i(?:'ll| will)?|next,? i(?:'ll| will)?|first,? i(?:'ll| will)?|starting (?:by|with|now)|beginning (?:by|with|now)|going to|will now|about to)\b/i;
const ACTION_VERB = /\b(create|write|edit|update|fix|implement|build|add|run|test|check|inspect|read|open|install|start|set up|setup|scaffold|generate|modify|refactor|verify|search|look|examine|explore|continue|proceed|work on|make|change|remove|delete|deploy|commit|push|scaffold)\w*\b/i;
const COMPLETION_EVIDENCE = /\b(done|completed|complete|finished|fixed|implemented|created|updated|added|passed|passing|verified|tests? (?:pass|passed|passing)|exit code 0|build (?:succeeds|succeeded|passes|passed)|summary|files changed|remaining (?:issues|caveats|limitations)|no further|goal (?:is )?complete)\b/i;

export function normaliseProse(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[`*_>#[\](){}]/g, ' ')
    .replace(/[^a-z0-9./-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wordSet(text) {
  return new Set(normaliseProse(text).split(' ').filter((word) => word.length > 2));
}

export function proseSimilarity(a, b) {
  const left = wordSet(a);
  const right = wordSet(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.max(left.size, right.size);
}

export function isAnnouncementOnly(text) {
  const value = String(text || '').trim();
  if (!value) return true;
  const future = FUTURE_INTENT.test(value);
  if (!future) return false;
  if (!ACTION_VERB.test(value)) return false;
  const evidence = COMPLETION_EVIDENCE.test(value);
  // Short future-tense messages are announcements even if they mention
  // past work ("Tests passed. Now I'll build the API." with no tool call
  // still ends the turn before the API work happens).
  if (value.length <= 700) return true;
  if (!evidence) return true;
  const sentences = value.split(/[.!?\n]+/).map((s) => s.trim()).filter(Boolean);
  const futureSentences = sentences.filter((s) => FUTURE_INTENT.test(s) && ACTION_VERB.test(s)).length;
  return sentences.length > 0 && futureSentences / sentences.length >= 0.5;
}

export function classifyNoToolResponse(content, previousAnnouncement = '') {
  const text = String(content || '').trim();
  const similarity = previousAnnouncement ? proseSimilarity(text, previousAnnouncement) : 0;
  const repeated = Boolean(previousAnnouncement) && (
    similarity >= 0.55
    || (normaliseProse(text).length > 40 && normaliseProse(previousAnnouncement).includes(normaliseProse(text).slice(0, 80)))
    || (normaliseProse(previousAnnouncement).length > 40 && normaliseProse(text).includes(normaliseProse(previousAnnouncement).slice(0, 80)))
  );
  const announcement = isAnnouncementOnly(text);
  return {
    announcement,
    repeated,
    similarity: Math.round(similarity * 1000) / 1000,
    stuck: announcement || repeated || !text,
    reason: !text ? 'empty' : repeated ? 'repeated_announcement' : announcement ? 'announcement_only' : 'final'
  };
}

const FILE_PATH = /(?:^|[\s"'`(])((?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}|[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|html|py|toml|ya?ml|sql|sh))\b/i;
const TOOL_NAME = /\b(shell_exec|write_file|read_file|list_files|search_files|search_web|http_get|git_status|git_diff|git_log|update_todo|spawn_subagent)\b/;

export function extractConcreteTarget(...texts) {
  for (const text of texts) {
    const match = String(text || '').match(FILE_PATH);
    if (match) return match[1].replace(/^\.\//, '');
  }
  return null;
}

export function isConcreteInstruction(text) {
  const value = String(text || '');
  return TOOL_NAME.test(value) && (FILE_PATH.test(value) || /command\s*[:=]/i.test(value) || /`[^`]{3,}`/.test(value));
}

// Turn a supervisor review into a directive the executor cannot satisfy
// with prose: it names the exact first tool call and a concrete file or
// command, even when the supervisor only wrote "continue improving X".
export function concreteDirective({ review = {}, todos = [], proseCycles = 0, lastAnnouncement = '' } = {}) {
  const findings = Array.isArray(review.findings) ? review.findings.map(String) : [];
  const instruction = String(review.next_instruction || '').trim();
  const pendingTodo = (Array.isArray(todos) ? todos : []).find((todo) => todo && todo.status !== 'done');
  const target = extractConcreteTarget(instruction, findings.join('\n'), pendingTodo?.title, lastAnnouncement);
  const escalation = proseCycles > 0
    ? `PROSE LOOP DETECTED (${proseCycles} announcement-only cycle${proseCycles === 1 ? '' : 's'}): do not explain, summarise or announce anything. `
    : '';
  const base = instruction || findings[0] || pendingTodo?.title || 'Continue with the highest-priority incomplete item.';
  if (isConcreteInstruction(instruction) && proseCycles === 0) {
    return `${escalation}Next instruction: ${instruction}\nYour next response MUST start with that tool call. Do not reply with prose first.`;
  }
  const firstCall = target
    ? `read_file path="${target}" (or write_file path="${target}" if it does not exist yet and you already know its full content)`
    : 'shell_exec command="pwd; ls -la; find . -maxdepth 2 -type f -not -path \'./node_modules/*\' | head -50"';
  const then = target
    ? `Then immediately edit "${target}" with write_file or shell_exec and run the relevant check (for example shell_exec command="npm test" or the project build command).`
    : 'Then, in the same turn, create or edit the highest-priority missing file with write_file (name the exact path) and run the relevant test/build command with shell_exec.';
  return [
    `${escalation}Next instruction: ${base}`,
    findings.length ? `Supervisor findings:\n${findings.map((item) => `- ${item}`).join('\n')}` : '',
    `MANDATORY FIRST TOOL CALL: ${firstCall}.`,
    then,
    'Your next response MUST be a tool call, not prose. Announcing what you will do without calling a tool wastes the cycle and will be rejected.'
  ].filter(Boolean).join('\n');
}

export function correctiveNudge({ content = '', reason = 'announcement_only', attempt = 1 } = {}) {
  const target = extractConcreteTarget(content);
  const firstCall = target
    ? `read_file path="${target}" or write_file path="${target}" with the complete new content`
    : 'shell_exec command="pwd; ls -la; find . -maxdepth 2 -type f -not -path \'./node_modules/*\' | head -50"';
  return [
    `STOP — ${reason === 'repeated_announcement' ? 'you repeated the same announcement' : 'that was an announcement with no tool call'} (attempt ${attempt}).`,
    'Do not explain or announce anything else. Your next response MUST contain a tool call.',
    `Start with exactly this: ${firstCall}.`,
    'Then keep calling tools in this same turn until you have made and verified concrete progress. Only send a final prose summary after tool evidence exists.'
  ].join('\n');
}

export const MAX_PROSE_CYCLES = 3;
export const MAX_PROSE_NUDGES_PER_TURN = 3;
