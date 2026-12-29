'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs').promises;

const { Pool } = require('metautil');

const { Planner, runOnPool } = require('../lib/planner.js');

const mockConsole = {
  info() {},
  warn() {},
  error() {},
};

const CONFIG = { concurrency: 5, size: 20, timeout: 1000 };
const OPTIONS = { applications: new Map(), console: mockConsole };

const makeDir = async () =>
  fsp.mkdtemp(path.join(os.tmpdir(), 'impress-planner-'));

const createPlanner = async (dir = makeDir()) =>
  new Planner(await dir, CONFIG, OPTIONS);

test('lib/planner - should initialize with empty tasks map', async () => {
  const planner = await createPlanner();
  assert.strictEqual(planner.tasks instanceof Map, true);
  assert.strictEqual(planner.tasks.size, 0);
  assert.strictEqual(planner.topics instanceof Map, true);
  await planner.stop();
});

test('lib/planner - should add and remove a task', async () => {
  const planner = await createPlanner();

  const id = await planner.add({
    app: 'test-app',
    name: 'task1',
    every: '1d',
    args: {},
    run: 'lib.task',
  });

  assert.strictEqual(typeof id, 'string');
  assert.ok(id.length > 0);
  assert.strictEqual(planner.tasks.has(id), true);

  await planner.remove(id);
  assert.strictEqual(planner.tasks.has(id), false);
  await planner.stop();
});

test('lib/planner - should stop tasks by name', async () => {
  const planner = await createPlanner();

  const id1 = await planner.add({
    app: 'app1',
    name: 'cleanup',
    every: '1d',
    args: {},
    run: 'lib.cleanup',
  });

  const id2 = await planner.add({
    app: 'app1',
    name: 'cleanup',
    every: '2d',
    args: {},
    run: 'lib.cleanup',
  });

  const id3 = await planner.add({
    app: 'app1',
    name: 'report',
    every: '1d',
    args: {},
    run: 'lib.report',
  });

  assert.strictEqual(planner.tasks.has(id1), true);
  assert.strictEqual(planner.tasks.has(id2), true);
  assert.strictEqual(planner.tasks.has(id3), true);

  await planner.stop('cleanup');

  assert.strictEqual(planner.tasks.has(id1), false);
  assert.strictEqual(planner.tasks.has(id2), false);
  assert.strictEqual(planner.tasks.has(id3), true);

  await planner.stop();
});

test('lib/planner - stop with no name removes all tasks', async () => {
  const planner = await createPlanner();

  const taskA = { app: 'app', name: 'a', every: '1d', args: {}, run: 'lib.a' };
  const taskB = { app: 'app', name: 'b', every: '1d', args: {}, run: 'lib.b' };
  await planner.add(taskA);
  await planner.add(taskB);

  assert.ok(planner.tasks.size >= 2);
  await planner.stop();
  assert.strictEqual(planner.tasks.size, 0);
});

test('lib/planner - should restore tasks from persisted files', async () => {
  const dir = await makeDir();
  const planner1 = await createPlanner(dir);
  const id = await planner1.add({
    app: 'app',
    name: 'persisted',
    every: '1d',
    args: { key: 'val' },
    run: 'lib.job',
  });
  assert.ok(id.length > 0);
  for (const task of planner1.tasks.values()) {
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
  }

  const planner2 = await createPlanner(dir);
  assert.strictEqual(planner2.tasks.has(id), true);
  const task = planner2.tasks.get(id);
  assert.strictEqual(task.name, 'persisted');
  assert.deepStrictEqual(task.args, { key: 'val' });
  await planner2.stop();
});

test('lib/planner - remove non-existent id should not throw', async () => {
  const planner = await createPlanner();
  await assert.doesNotReject(() => planner.remove('nonexistent-id'));
  await planner.stop();
});

const createApp = (invoke, wait = 1000) => {
  const pool = new Pool({ timeout: wait });
  const links = new Map();
  const config = { workers: { wait, timeout: 1000 } };
  const addWorker = (worker) => {
    links.set(worker, { call: () => invoke(worker) });
    pool.add(worker);
  };
  return { pool, links, config, addWorker };
};

test('lib/planner - exclusive call returns its worker to pool', async () => {
  const app = createApp(async (worker) => worker.id);
  const worker = { id: 1 };
  app.addWorker(worker);
  const request = { method: 'lib.job', args: {}, exclusive: true };
  assert.strictEqual(await runOnPool(app, request), 1);
  assert.strictEqual(app.pool.isFree(worker), true);
  assert.strictEqual(await runOnPool(app, request), 1);
});

test('lib/planner - shared call waits for a busy worker', async () => {
  const app = createApp(async (worker) => worker.id);
  const worker = { id: 1 };
  app.addWorker(worker);
  const lease = await app.pool.capture();
  const waiting = runOnPool(app, { method: 'lib.job', args: {} });
  assert.strictEqual(app.pool.pending, 1);
  lease.release();
  assert.strictEqual(await waiting, 1);
  assert.strictEqual(app.pool.isFree(worker), true);
});

test('lib/planner - failed call keeps its error and frees worker', async () => {
  const app = createApp(async () => {
    throw new Error('Job failed');
  });
  const worker = { id: 1 };
  app.addWorker(worker);
  const request = { method: 'lib.job', args: {}, exclusive: true };
  await assert.rejects(runOnPool(app, request), /Job failed/);
  assert.strictEqual(app.pool.isFree(worker), true);
});

test('lib/planner - no thread available for empty or busy pool', async () => {
  const app = createApp(async () => 1, 10);
  const request = { method: 'lib.job', args: {} };
  await assert.rejects(runOnPool(app, request), /No thread available/);
  app.addWorker({ id: 1 });
  await app.pool.capture();
  await assert.rejects(runOnPool(app, request), /No thread available/);
});

test('lib/planner - rejected task does not release a permit', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const app = createApp(() => promise);
  app.addWorker({ id: 1 });
  const applications = new Map([['app', app]]);
  const config = { concurrency: 1, size: 0, timeout: 1000 };
  const options = { applications, console: mockConsole };
  const planner = await new Planner(await makeDir(), config, options);
  t.after(() => planner.stop());
  const record = { app: 'app', name: 'job', every: '1d', args: {} };
  const first = await planner.add({ ...record, run: 'lib.first' });
  const second = await planner.add({ ...record, run: 'lib.second' });
  for (const task of planner.tasks.values()) clearTimeout(task.timer);
  const running = planner.execute(planner.tasks.get(first));
  await planner.execute(planner.tasks.get(second));
  assert.match(planner.tasks.get(second).error.message, /queue is full/);
  resolve('done');
  await running;
  const task = planner.tasks.get(first);
  assert.strictEqual(task.result, 'done');
  assert.strictEqual(task.executing, false);
  assert.strictEqual(planner.topics.size, 0);
});
