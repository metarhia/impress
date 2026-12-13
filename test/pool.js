'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { callLimit, WorkerPool, runOnPool } = require('../lib/pool.js');

const CONFIG = { workers: { timeout: 100 } };
const CLOSED = { message: 'Link closed' };
const BUSY = { message: 'No thread available', code: 'ENOTHREAD' };

// Workers are names. Their calls stay pending until they are settled.
const createApp = (names) => {
  const pool = new WorkerPool({ size: names.length || 1, timeout: 50 });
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
  app.runs = () => calls.filter((call) => call.method === 'run');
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
  for (const name of names) app.start(name);
  return app;
};

const shared = { method: 'lib.job', args: {} };
const exclusive = { ...shared, exclusive: true };

const tick = () => new Promise(setImmediate);

test('lib/pool - a job waits for a worker that starts', async () => {
  const app = createApp([]);
  await assert.rejects(runOnPool(app, shared), BUSY);
  const waiting = runOnPool(app, shared);
  app.start('a');
  const call = await app.nextCall(1);
  call.resolve('done');
  assert.strictEqual(await waiting, 'done');
});

test('lib/pool - a pool without workers refuses at once', async () => {
  const pool = new WorkerPool({ size: 0, timeout: 60000 });
  await assert.rejects(pool.take(), BUSY);
});

test('lib/pool - a worker lost before the call refuses it', async () => {
  const app = createApp(['a']);
  const waiting = runOnPool(app, shared);
  app.crash('a');
  await assert.rejects(waiting, BUSY);
  assert.strictEqual(app.calls.length, 0);
});

test('lib/pool - shared jobs run together on every worker', async () => {
  const app = createApp(['a', 'b']);
  const running = [1, 2, 3, 4].map(() => runOnPool(app, shared));
  await app.nextCall(4);
  const workers = app.calls.map((call) => call.worker);
  assert.deepStrictEqual(workers, ['a', 'b', 'a', 'b']);
  for (const call of app.calls) call.resolve();
  await Promise.all(running);
});

test('lib/pool - an exclusive job runs alone and in its turn', async () => {
  const app = createApp(['a']);
  const before = [runOnPool(app, shared), runOnPool(app, shared)];
  await app.nextCall(2);
  const alone = runOnPool(app, exclusive);
  const after = [runOnPool(app, shared), runOnPool(app, shared)];
  await tick();
  // Shared jobs that come later do not go ahead of it
  assert.strictEqual(app.calls.length, 2);
  app.calls[0].resolve();
  await before[0];
  await tick();
  assert.strictEqual(app.calls.length, 2);
  app.calls[1].resolve();
  const call = await app.nextCall(3);
  await tick();
  assert.strictEqual(app.calls.length, 3);
  call.resolve('alone');
  assert.strictEqual(await alone, 'alone');
  await app.nextCall(5);
  for (const item of app.calls) item.resolve();
  await Promise.all(after);
});

test('lib/pool - an exclusive job leaves other workers open', async () => {
  const app = createApp(['a', 'b']);
  const held = runOnPool(app, shared);
  const busy = await app.nextCall(1);
  const alone = runOnPool(app, exclusive);
  const free = await app.nextCall(2);
  assert.notStrictEqual(free.worker, busy.worker);
  const next = runOnPool(app, shared);
  assert.strictEqual((await app.nextCall(3)).worker, busy.worker);
  for (const call of app.calls) call.resolve();
  await Promise.all([held, alone, next]);
});

test('lib/pool - an exclusive job that gives up frees its claim', async () => {
  const app = createApp(['a']);
  const held = runOnPool(app, shared);
  await app.nextCall(1);
  const alone = runOnPool(app, exclusive);
  const behind = runOnPool(app, shared);
  await assert.rejects(alone, BUSY);
  behind.catch(() => {});
  const next = runOnPool(app, shared);
  await app.nextCall(2);
  for (const call of app.calls) call.resolve();
  await Promise.all([held, next]);
});

for (const request of [shared, exclusive]) {
  const kind = request.exclusive ? 'an exclusive' : 'a shared';

  test(`lib/pool - ${kind} job holds its worker to the end`, async () => {
    const app = createApp(['a']);
    const timedOut = runOnPool(app, request);
    const job = await app.nextCall(1);
    job.reject(new Error('Timeout of 100ms reached'));
    await assert.rejects(timedOut, { message: 'Timeout of 100ms reached' });
    const next = runOnPool(app, exclusive);
    const idle = await app.nextCall(2);
    assert.strictEqual(idle.method, 'idle');
    await tick();
    assert.strictEqual(app.calls.length, 2);
    idle.resolve();
    const call = await app.nextCall(3);
    assert.strictEqual(call.method, 'run');
    call.resolve('done');
    assert.strictEqual(await next, 'done');
  });

  test(`lib/pool - replaces a worker lost in ${kind} call`, async () => {
    const app = createApp(['a', 'b']);
    const lost = runOnPool(app, request);
    const { worker } = await app.nextCall(1);
    app.crash(worker);
    await assert.rejects(lost, CLOSED);
    app.start('c');
    const both = [runOnPool(app, exclusive), runOnPool(app, exclusive)];
    await Promise.all([1, 2].map(() => tick()));
    const used = app.runs().slice(1);
    const other = worker === 'a' ? 'b' : 'a';
    const workers = used.map((call) => call.worker).toSorted();
    assert.deepStrictEqual(workers, [other, 'c']);
    for (const call of app.calls) call.resolve();
    await Promise.all(both);
  });
}

test('lib/pool - an old job does not free the replacement', async () => {
  const app = createApp(['a']);
  const timedOut = runOnPool(app, exclusive);
  const job = await app.nextCall(1);
  job.reject(new Error('Timeout of 100ms reached'));
  await assert.rejects(timedOut);
  await app.nextCall(2);
  app.start('b');
  const held = runOnPool(app, exclusive);
  const call = await app.nextCall(3);
  app.crash('a');
  await tick();
  const waiting = runOnPool(app, exclusive);
  await tick();
  assert.strictEqual(app.runs().length, 2);
  call.resolve();
  await held;
  (await app.nextCall(4)).resolve('done');
  assert.strictEqual(await waiting, 'done');
});

test('lib/pool - a claim on a lost worker moves to another', async () => {
  const app = createApp(['a']);
  const lost = runOnPool(app, shared);
  await app.nextCall(1);
  const alone = runOnPool(app, exclusive);
  await tick();
  app.crash('a');
  await assert.rejects(lost, CLOSED);
  app.start('b');
  const call = app.runs().at(-1) ?? null;
  await tick();
  const moved = app.runs().at(-1);
  assert.notStrictEqual(moved, call);
  assert.strictEqual(moved.worker, 'b');
  moved.resolve('done');
  assert.strictEqual(await alone, 'done');
});

test('lib/pool - zero timeout sets no limit', () => {
  assert.deepStrictEqual(callLimit(3000, 2000), { timeout: 6000 });
  const { timeout, signal } = callLimit(0, 2000);
  assert.strictEqual(timeout, 0);
  assert.strictEqual(signal instanceof AbortSignal, true);
});
