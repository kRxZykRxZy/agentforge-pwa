import test from 'node:test';
import assert from 'node:assert/strict';
import { searchWeb, httpGet, parseDuckDuckGoHtml } from '../server/tools.js';

test('search_web parses DuckDuckGo HTML (Workers-safe, no python)', async () => {
  const html = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fnews">NVIDIA &amp; news</a>
  <a class="result__snippet">Latest <b>NVIDIA</b> update</a>`;
  assert.deepEqual(parseDuckDuckGoHtml(html, 8), [
    { title: 'NVIDIA & news', url: 'https://example.com/news', snippet: 'Latest NVIDIA update', date: null }
  ]);
  let seen;
  const result = await searchWeb('NVIDIA latest news', 8, undefined, null, async (url, options) => {
    seen = { url, body: options.body };
    return new Response(html, { status: 200 });
  });
  assert.match(seen.url, /html\.duckduckgo\.com/);
  assert.match(seen.body, /q=NVIDIA/);
  assert.equal(result.results[0].url, 'https://example.com/news');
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
