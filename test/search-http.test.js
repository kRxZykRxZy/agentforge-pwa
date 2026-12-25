import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { searchWeb, httpGet, SEARCH_WEB_SCRIPT } from '../server/tools.js';

test('search_web runs a real python script file, no literal \\n code', async () => {
  const script = await readFile(SEARCH_WEB_SCRIPT, 'utf8');
  assert.match(script, /from ddgs import DDGS/);
  assert.doesNotMatch(script, /\\nfrom ddgs/);
  let seen;
  const result = await searchWeb('NVIDIA latest news', 8, undefined, async (cmd, args) => {
    seen = { cmd, args };
    return { stdout: JSON.stringify([{ title: 'NVIDIA', href: 'https://example.com', body: 'news' }]) };
  });
  assert.equal(seen.cmd, 'python3');
  assert.deepEqual(seen.args.slice(1), ['NVIDIA latest news', '8']);
  assert.match(seen.args[0], /search_web\.py$/);
  assert.equal(result.results[0].url, 'https://example.com');
});

test('http_get sends browser user-agent and retries transient failures', async () => {
  let calls = 0;
  const result = await httpGet('https://example.com/', undefined, async (url, options) => {
    calls++;
    assert.match(options.headers['User-Agent'], /Mozilla\/5\.0/);
    if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'reset' } });
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  });
  assert.equal(calls, 2);
  assert.equal(result.body, 'ok');
  assert.equal(result.attempts, 2);
});

test('http_get surfaces error cause after retries and blocks private URLs', async () => {
  await assert.rejects(
    httpGet('https://example.com/', undefined, async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'dns failed' } });
    }),
    /after 3 attempts: fetch failed: ENOTFOUND: dns failed/
  );
  await assert.rejects(httpGet('http://127.0.0.1/admin'), /Private or local/);
});
