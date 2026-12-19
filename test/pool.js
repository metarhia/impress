'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { callLimit, WorkerPool, runOnPool } = require('../lib/pool.js');

const CONFIG = { workers: { timeout: 100 } };
const CLOSED = { message: 'Link closed' };
const BUSY = { message: 'No thread available', code: 'ENOTHREAD' };

// Workers are names. Their calls stay pending until they are settled.
const createApp = (names) => {
  const pool = new WorkerPool({ timeout: 50 });
  const links = new Map();
  const calls = [];
  const app = { config: CONFIG, pool, links, calls };
  app.start = (worker) => {
    const call = (unit, method) => {
      const settled = Promise.withResolvers();
      calls.push({ worker, method, ...settled });
      return settled.promise;
    };
    links.set(worker, { call });
    pool.add(worker);
  };
  app.crash = (worker) => {
    links.delete(worker);
    pool.remove(worker);
    for (const call of calls) {
      if (call.worker === worker) call.reject(new Error(CLOSED.message));
    }
  };
  app.nextCall = async (count) => {
    for (let i = 0; i < 1000 && calls.length < count; i++) {
      await new Promise(setImmediate);
    }
    assert.ok(calls.length >= count, `No call ${count}`);
    return calls[count - 1];
  };
  for (const name of names) {
    app.start(name);
    pool.release(name);
  }
  return app;
};

const shared = { method: 'lib.job', args: {} };
const exclusive = { ...shared, exclusive: true };

test('lib/pool - a worker is busy until it has started', async () => {
  const app = createApp([]);
  app.start('a');
  await assert.rejects(runOnPool(app, shared), BUSY);
  const waiting = runOnPool(app, shared);
  app.pool.release('a');
  const call = await app.nextCall(1);
  call.resolve('done');
  assert.strictEqual(await waiting, 'done');
  assert.strictEqual(app.pool.isFree('a'), true);
});

test('lib/pool - a worker lost before the call refuses it', async () => {
  const app = createApp(['a']);
  const waiting = runOnPool(app, shared);
  app.crash('a');
  await assert.rejects(waiting, BUSY);
  assert.strictEqual(app.calls.length, 0);
});

test('lib/pool - a shared call returns the worker it waited for', async () => {
  const app = createApp(['a']);
  const first = runOnPool(app, exclusive);
  const second = runOnPool(app, shared);
  const held = await app.nextCall(1);
  held.resolve(1);
  assert.strictEqual(await first, 1);
  const waited = await app.nextCall(2);
  assert.strictEqual(app.pool.isFree('a'), false);
  waited.resolve(2);
  assert.strictEqual(await second, 2);
  assert.strictEqual(app.pool.isFree('a'), true);
  assert.strictEqual(app.pool.available, 1);
});

for (const request of [shared, exclusive]) {
  const kind = request.exclusive ? 'an exclusive' : 'a shared';
  test(`lib/pool - replaces a worker lost in ${kind} call`, async () => {
    const app = createApp(['a', 'b']);
    const lost = runOnPool(app, request);
    const { worker } = await app.nextCall(1);
    app.crash(worker);
    await assert.rejects(lost, CLOSED);
    assert.strictEqual(app.pool.available, 1);

    app.start('c');
    assert.strictEqual(app.pool.available, 1);
    app.pool.release('c');
    assert.strictEqual(app.pool.size, 2);
    assert.strictEqual(app.pool.available, 2);

    const both = [runOnPool(app, exclusive), runOnPool(app, exclusive)];
    const last = await app.nextCall(3);
    const used = [app.calls[1].worker, last.worker];
    assert.deepStrictEqual(used.toSorted(), ['b', 'c']);
    for (const call of app.calls) call.resolve();
    await Promise.all(both);
  });
}

test('lib/pool - a job that outlives its reply keeps the worker', async () => {
  const app = createApp(['a']);
  const timedOut = runOnPool(app, exclusive);
  const job = await app.nextCall(1);
  job.reject(new Error('Timeout of 100ms reached'));
  await assert.rejects(timedOut, { message: 'Timeout of 100ms reached' });
  assert.strictEqual(app.pool.isFree('a'), false);
  const next = runOnPool(app, exclusive);
  const idle = await app.nextCall(2);
  assert.strictEqual(idle.method, 'idle');
  await new Promise(setImmediate);
  assert.strictEqual(app.calls.length, 2);
  idle.resolve();
  const call = await app.nextCall(3);
  assert.strictEqual(call.method, 'run');
  call.resolve('done');
  assert.strictEqual(await next, 'done');
  assert.strictEqual(app.pool.isFree('a'), true);
});

test('lib/pool - an old job does not free the replacement', async () => {
  const app = createApp(['a']);
  const timedOut = runOnPool(app, exclusive);
  const job = await app.nextCall(1);
  job.reject(new Error('Timeout of 100ms reached'));
  await assert.rejects(timedOut);
  const idle = await app.nextCall(2);
  app.crash('a');
  await assert.rejects(idle.promise, CLOSED);
  app.start('b');
  app.pool.release('b');
  assert.strictEqual(app.pool.available, 1);
  assert.strictEqual(app.pool.isFree('b'), true);
});

test('lib/pool - a waiting call gets the replacement', async () => {
  const app = createApp(['a']);
  app.crash('a');
  const waiting = runOnPool(app, shared);
  app.start('b');
  app.pool.release('b');
  const call = await app.nextCall(1);
  assert.strictEqual(call.worker, 'b');
  call.resolve('done');
  assert.strictEqual(await waiting, 'done');
});

test('lib/pool - zero timeout sets no limit', () => {
  assert.deepStrictEqual(callLimit(3000, 2000), { timeout: 6000 });
  const { timeout, signal } = callLimit(0, 2000);
  assert.strictEqual(timeout, 0);
  assert.strictEqual(signal instanceof AbortSignal, true);
});
