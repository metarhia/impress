'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { KeyedSemaphore } = require('metautil');
const { createQueue, SharedQueue } = require('../lib/queue.js');

const FULL = /queue is full/;

test('queue - a zero timeout refuses at once and never waits', () => {
  const options = { concurrency: 1, size: 5, timeout: 0 };
  const shared = new SharedQueue(new KeyedSemaphore(), 'svc', options);
  for (const queue of [createQueue(options), shared]) {
    assert.strictEqual(queue.take(), null);
    assert.throws(() => queue.take(), FULL);
    queue.leave();
    assert.strictEqual(queue.take(), null);
    queue.leave();
  }
});

test('queue - an aborted call takes neither a slot nor a place', async () => {
  const queue = createQueue({ concurrency: 1, size: 1, timeout: 1000 });
  const reason = new Error('Gone');
  assert.throws(() => queue.take(AbortSignal.abort(reason)), reason);
  assert.ok(queue.empty);
  queue.take();
  const controller = new AbortController();
  const waiting = queue.take(controller.signal);
  controller.abort(reason);
  await assert.rejects(waiting, reason);
  assert.strictEqual(queue.pending, 0);
  queue.leave();
  assert.ok(queue.empty);
});

test('queue - a replaced name keeps its limit while it is in use', () => {
  const queues = new KeyedSemaphore();
  const before = new SharedQueue(queues, 'svc', { concurrency: 1 });
  const after = new SharedQueue(queues, 'svc', { concurrency: 2 });
  before.take();
  assert.throws(() => after.take(), FULL);
  before.leave();
  assert.strictEqual(queues.count, 0);
  after.take();
  after.take();
  assert.throws(() => before.take(), FULL);
  after.leave();
  after.leave();
  assert.strictEqual(queues.count, 0);
});
