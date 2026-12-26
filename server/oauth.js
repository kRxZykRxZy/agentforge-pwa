// GitHub OAuth login (allowlisted) + Cloudflare OAuth account control.
// Pure helpers shared by the Cloudflare Worker host (worker/app.js) and
// the Node host (server/index.js). No secrets are ever returned to clients.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const allowedGithubLogin = (env = process.env) =>
  String(env.GITHUB_ALLOWED_LOGIN || 'kRxZykRxZy').trim();
export const githubOAuthConfigured = (env = process.env) =>
  Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET);
export const cloudflareOAuthConfigured = (env = process.env) =>
  Boolean(env.CLOUDFLARE_OAUTH_CLIENT_ID && env.CLOUDFLARE_OAUTH_CLIENT_SECRET);
export const legacyPasswordLoginEnabled = (env = process.env) =>
  String(env.ALLOW_LEGACY_PASSWORD_LOGIN || '').toLowerCase() === 'true';

// Auth is always required once GitHub OAuth is configured (or legacy
// password login is explicitly re-enabled for local recovery).
export const authRequired = (env = process.env) =>
  githubOAuthConfigured(env) || legacyPasswordLoginEnabled(env);

export function appBaseUrl(env = process.env, requestUrl = '') {
  const configured = String(env.APP_BASE_URL || '').trim().replace(/\/$/, '');
  if (configured) return configured;
  return requestUrl ? new URL(requestUrl).origin : '';
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

// Signed, expiring OAuth state (CSRF) bound to a purpose, carried in an
// HttpOnly cookie and echoed back by the provider.
export function createOAuthState(secret, purpose) {
  const payload = b64url(JSON.stringify({
    purpose, nonce: randomBytes(16).toString('hex'), exp: Date.now() + 10 * 60 * 1000
  }));
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
export function verifyOAuthState(secret, state, purpose) {
  const [payload, sig] = String(state || '').split('.');
  if (!payload || !sig) return false;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.purpose === purpose && data.exp > Date.now();
  } catch { return false; }
}

export function githubAuthorizeUrl(env, baseUrl, state) {
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', env.GITHUB_OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', `${baseUrl}/api/auth/github/callback`);
  url.searchParams.set('scope', 'read:user');
  url.searchParams.set('state', state);
  url.searchParams.set('allow_signup', 'false');
  return url.toString();
}

// Cloudflare self-managed OAuth clients (authorization-code flow).
// Scopes default to the agent's account-control needs; the client must be
// created with at least these scopes (see README). offline_access asks
// for a refresh token so the agent keeps working between logins.
export const DEFAULT_CLOUDFLARE_SCOPES = [
  'offline_access', 'user-details.read', 'account-settings.read',
  'workers-scripts.write', 'workers-kv-storage.write', 'workers-r2.write',
  'workers-d1.write', 'pages.write', 'zone.read', 'dns.write'
];
export function cloudflareScopes(env = process.env) {
  const configured = String(env.CLOUDFLARE_OAUTH_SCOPES || '').trim();
  return configured ? configured.split(/[\s,]+/).filter(Boolean) : DEFAULT_CLOUDFLARE_SCOPES;
}
export function cloudflareAuthorizeUrl(env, baseUrl, state) {
  const url = new URL('https://dash.cloudflare.com/oauth2/auth');
  url.searchParams.set('client_id', env.CLOUDFLARE_OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', `${baseUrl}/api/auth/cloudflare/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', cloudflareScopes(env).join(' '));
  url.searchParams.set('state', state);
  return url.toString();
}

async function postForm(url, params, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(30000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error_description || data.error || `OAuth token exchange failed (${res.status}).`);
  }
  return data;
}

export async function exchangeGithubCode(env, baseUrl, code) {
  const token = await postForm('https://github.com/login/oauth/access_token', {
    client_id: env.GITHUB_OAUTH_CLIENT_ID,
    client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
    code, redirect_uri: `${baseUrl}/api/auth/github/callback`
  });
  if (!token.access_token) throw new Error('GitHub did not return an access token.');
  const res = await fetch('https://api.github.com/user', {
    headers: {
      authorization: `Bearer ${token.access_token}`, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'AgentForge'
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`GitHub user lookup failed (${res.status}).`);
  const user = await res.json();
  return { login: String(user.login || ''), id: user.id };
}

export function isAllowedGithubUser(login, env = process.env) {
  return Boolean(login) && login.toLowerCase() === allowedGithubLogin(env).toLowerCase();
}

export async function exchangeCloudflareCode(env, baseUrl, code) {
  return postForm('https://dash.cloudflare.com/oauth2/token', {
    grant_type: 'authorization_code', code,
    redirect_uri: `${baseUrl}/api/auth/cloudflare/callback`,
    client_id: env.CLOUDFLARE_OAUTH_CLIENT_ID,
    client_secret: env.CLOUDFLARE_OAUTH_CLIENT_SECRET
  });
}
export async function refreshCloudflareToken(env, refreshToken) {
  return postForm('https://dash.cloudflare.com/oauth2/token', {
    grant_type: 'refresh_token', refresh_token: refreshToken,
    client_id: env.CLOUDFLARE_OAUTH_CLIENT_ID,
    client_secret: env.CLOUDFLARE_OAUTH_CLIENT_SECRET
  });
}

// Session subject check: GitHub sessions only for the allowlisted login;
// legacy workspace sessions only while legacy login is enabled.
export function sessionSubjectAllowed(sub, env = process.env) {
  if (typeof sub !== 'string') return false;
  if (sub.startsWith('github:')) return isAllowedGithubUser(sub.slice(7), env);
  if (sub === 'agentforge-workspace') return legacyPasswordLoginEnabled(env) && !githubOAuthConfigured(env);
  return false;
}

export const stateCookie = (name, value, secure) =>
  `${name}=${encodeURIComponent(value)}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Path=/api/auth; Max-Age=600`;
export const clearStateCookie = (name) =>
  `${name}=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0`;
export const pkceChallenge = (verifier) =>
  createHash('sha256').update(verifier).digest('base64url');
