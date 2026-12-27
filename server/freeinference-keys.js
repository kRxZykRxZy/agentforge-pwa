// FreeInference account rollover: multiple keys (accounts), one active.
// Env: FREEINFERENCE_API_KEY (account 1), FREEINFERENCE_API_KEY_2,
// FREEINFERENCE_API_KEY_3, ... and/or FREEINFERENCE_API_KEYS (comma list).
// On auth/quota/rate-limit errors the active key is cooled down and the
// next account takes over. Keys are never exposed — status is masked.
export function freeInferenceKeys(env = process.env) {
  const keys = [];
  const add = (value) => {
    const key = String(value || '').trim();
    if (key && !/replace|your[-_ ]?key/i.test(key) && !keys.includes(key)) keys.push(key);
  };
  add(env.FREEINFERENCE_API_KEY);
  for (let i = 2; i <= 8; i++) add(env[`FREEINFERENCE_API_KEY_${i}`]);
  for (const key of String(env.FREEINFERENCE_API_KEYS || '').split(',')) add(key);
  return keys;
}

let activeIndex = 0;
const cooldownUntil = new Map(); // index -> epoch ms

export function activeKeyIndex(keys = freeInferenceKeys()) {
  if (!keys.length) return -1;
  const now = Date.now();
  for (let offset = 0; offset < keys.length; offset++) {
    const index = (activeIndex + offset) % keys.length;
    if ((cooldownUntil.get(index) || 0) <= now) {
      activeIndex = index;
      return index;
    }
  }
  // All cooled down: use the one recovering soonest.
  let best = 0;
  for (let i = 1; i < keys.length; i++) {
    if ((cooldownUntil.get(i) || 0) < (cooldownUntil.get(best) || 0)) best = i;
  }
  activeIndex = best;
  return best;
}

export function isRolloverError(error) {
  const status = error?.statusCode ?? error?.status ?? error?.response?.status;
  if ([401, 402, 403, 429].includes(status)) return true;
  const message = String(error?.message || '');
  return /quota|rate.?limit|insufficient|balance|exceeded.*(limit|quota)|too many requests|unauthorized|invalid api key/i.test(message);
}

function cooldownMs(error) {
  const status = error?.statusCode ?? error?.status ?? error?.response?.status;
  const message = String(error?.message || '');
  if (status === 429) return 5 * 60 * 1000;
  if (status === 401 || status === 403) return 60 * 60 * 1000;
  if (status === 402 || /quota|balance|exceeded/i.test(message)) {
    // Daily quota resets at midnight UTC.
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return Math.max(60 * 1000, midnight - now.getTime());
  }
  return 5 * 60 * 1000;
}

// Mark a key as failed and advance to the next account. Returns the new
// active index, or -1 when there is no other key to roll over to.
export function rolloverKey(failedIndex, error, keys = freeInferenceKeys()) {
  if (keys.length < 2) return -1;
  cooldownUntil.set(failedIndex, Date.now() + cooldownMs(error));
  activeIndex = (failedIndex + 1) % keys.length;
  return activeKeyIndex(keys);
}

export function freeInferenceAccountStatus(env = process.env) {
  const keys = freeInferenceKeys(env);
  const active = activeKeyIndex(keys);
  return {
    configured: keys.length,
    activeAccount: active >= 0 ? active + 1 : null,
    accounts: keys.map((_, index) => ({
      account: index + 1,
      active: index === active,
      coolingDownUntil: (cooldownUntil.get(index) || 0) > Date.now()
        ? new Date(cooldownUntil.get(index)).toISOString() : null,
      masked: '••••••••'
    }))
  };
}

// Client identity: FreeInference names the client from the product token
// at the start of the User-Agent (generic SDK UAs are not counted as an
// agent client at all). Identify like OpenCode/OpenClaw do — UA product
// token first, AgentForge disclosed in the comment and X-Title — instead
// of the OpenAI SDK default. FREEINFERENCE_USER_AGENT overrides the UA.
export function freeInferenceClientHeaders(env = process.env) {
  return {
    'user-agent': String(env.FREEINFERENCE_USER_AGENT || '').trim()
      || 'opencode/1.0 (AgentForge; OpenClaw-compatible)',
    'x-title': 'AgentForge',
    'x-opencode-client': 'cli',
    originator: 'opencode'
  };
}

// Test hook.
export function resetKeyRollover() {
  activeIndex = 0;
  cooldownUntil.clear();
}
