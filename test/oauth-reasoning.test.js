import test from 'node:test';
import assert from 'node:assert/strict';
import { REASONING_LEVELS, normaliseReasoningLevel, maxTokensForReasoning, downgradeReasoningLevel, isReasoningRejection, cycleBudgets } from '../server/reasoning.js';
import { createOAuthState, verifyOAuthState, githubAuthorizeUrl, cloudflareAuthorizeUrl, isAllowedGithubUser, sessionSubjectAllowed, authRequired } from '../server/oauth.js';

test('reasoning levels end-to-end values', () => {
  assert.deepEqual(REASONING_LEVELS, ['none','minimal','low','medium','high','xhigh','max']);
  assert.equal(normaliseReasoningLevel('HIGH'), 'high');
  assert.equal(normaliseReasoningLevel('bogus'), null);
  assert.ok(maxTokensForReasoning('max') > maxTokensForReasoning('none'));
  assert.equal(downgradeReasoningLevel('max'), 'xhigh');
  assert.equal(downgradeReasoningLevel('none'), null);
  assert.equal(isReasoningRejection({ status: 400, message: 'reasoning_effort not supported' }), true);
  assert.equal(isReasoningRejection({ status: 500, message: 'reasoning' }), false);
});

test('executor cycle budgets are generous by default', () => {
  const b = cycleBudgets({});
  assert.equal(b.persistentToolCalls, 120);
  assert.equal(b.agentToolCalls, 60);
  assert.equal(b.reviewIntervalSeconds, 0);
  assert.ok(b.requestTimeoutMs >= 900000);
});

test('github oauth allowlist + state + session subjects', () => {
  const env = { GITHUB_OAUTH_CLIENT_ID: 'id', GITHUB_OAUTH_CLIENT_SECRET: 's', GITHUB_ALLOWED_LOGIN: 'kRxZykRxZy' };
  assert.equal(authRequired(env), true);
  assert.equal(isAllowedGithubUser('krxzykrxzy', env), true);
  assert.equal(isAllowedGithubUser('someoneelse', env), false);
  assert.equal(sessionSubjectAllowed('github:kRxZykRxZy', env), true);
  assert.equal(sessionSubjectAllowed('github:evil', env), false);
  assert.equal(sessionSubjectAllowed('agentforge-workspace', env), false);
  const state = createOAuthState('secret', 'github-login');
  assert.equal(verifyOAuthState('secret', state, 'github-login'), true);
  assert.equal(verifyOAuthState('secret', state, 'cloudflare-connect'), false);
  assert.equal(verifyOAuthState('wrong', state, 'github-login'), false);
  const url = new URL(githubAuthorizeUrl(env, 'https://example.com', state));
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.com/api/auth/github/callback');
  assert.equal(url.searchParams.get('scope'), 'read:user');
});

test('cloudflare oauth authorize url + scopes', () => {
  const env = { CLOUDFLARE_OAUTH_CLIENT_ID: 'cid', CLOUDFLARE_OAUTH_CLIENT_SECRET: 's' };
  const url = new URL(cloudflareAuthorizeUrl(env, 'https://example.com', 'st'));
  assert.equal(url.origin + url.pathname, 'https://dash.cloudflare.com/oauth2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.com/api/auth/cloudflare/callback');
  assert.match(url.searchParams.get('scope'), /offline_access/);
  assert.match(url.searchParams.get('scope'), /workers-scripts\.write/);
});
