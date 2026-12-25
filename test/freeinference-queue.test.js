import test from 'node:test';
import assert from 'node:assert/strict';
import { FifoQueue, QueueTimeoutError } from '../server/freeinference-queue.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('runs strictly one at a time in FIFO order', async () => {
  const queue = new FifoQueue();
  const order = [];
  let active = 0;
  let maxActive = 0;
  const make = (name, ms) => queue.enqueue(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${name}`);
    await delay(ms);
    order.push(`end:${name}`);
    active -= 1;
    return name;
  });
  const results = await Promise.all([make('a', 30), make('b', 5), make('c', 5)]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  assert.equal(maxActive, 1);
  assert.equal(queue.stats.completed, 3);
});

test('queue timeout drops a waiting entry before it runs', async () => {
  const queue = new FifoQueue();
  const first = queue.enqueue(async () => { await delay(60); return 'first'; });
  let ran = false;
  const second = queue.enqueue(async () => { ran = true; return 'second'; }, { queueTimeoutMs: 15 });
  await assert.rejects(second, QueueTimeoutError);
  assert.equal(await first, 'first');
  await delay(10);
  assert.equal(ran, false);
});

test('cancelling a queued entry removes it; later entries still run', async () => {
  const queue = new FifoQueue();
  const first = queue.enqueue(async () => { await delay(40); return 'first'; });
  const controller = new AbortController();
  const second = queue.enqueue(async () => 'second', { signal: controller.signal });
  const third = queue.enqueue(async () => 'third');
  controller.abort();
  await assert.rejects(second, /cancelled|aborted/i);
  assert.equal(await first, 'first');
  assert.equal(await third, 'third');
});

test('execution timeout aborts the task signal and frees the slot after settle', async () => {
  const queue = new FifoQueue();
  let aborted = false;
  const slow = queue.enqueue((signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    setTimeout(resolve, 500);
  }), { executionTimeoutMs: 20 });
  const next = queue.enqueue(async () => 'next');
  await assert.rejects(slow, QueueTimeoutError);
  assert.equal(aborted, true);
  assert.equal(await next, 'next');
});

test('cancelling a running entry rejects caller but slot waits for settle', async () => {
  const queue = new FifoQueue();
  const controller = new AbortController();
  const order = [];
  const running = queue.enqueue(async () => {
    await delay(50); // ignores abort signal on purpose
    order.push('running-settled');
    return 'running';
  }, { signal: controller.signal });
  const next = queue.enqueue(async () => { order.push('next-started'); return 'next'; });
  await delay(10);
  controller.abort();
  await assert.rejects(running, /cancelled|aborted/i);
  assert.deepEqual(order, []); // next must not start early: strict concurrency
  assert.equal(await next, 'next');
  assert.deepEqual(order, ['running-settled', 'next-started']);
});

test('already-aborted signal rejects without running', async () => {
  const queue = new FifoQueue();
  const controller = new AbortController();
  controller.abort();
  let ran = false;
  await assert.rejects(queue.enqueue(async () => { ran = true; }, { signal: controller.signal }));
  assert.equal(ran, false);
});

test('task errors propagate and queue continues', async () => {
  const queue = new FifoQueue();
  await assert.rejects(queue.enqueue(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await queue.enqueue(async () => 'ok'), 'ok');
});
