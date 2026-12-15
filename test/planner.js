'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs').promises;

const { Planner } = require('../lib/planner.js');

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

for (const size of [0, 1]) {
  test(`scheduler keeps the active slot on refusal, size ${size}`, async () => {
    const config = { concurrency: 1, size, timeout: 10 };
    const planner = await new Planner(await makeDir(), config, OPTIONS);
    const hold = Promise.withResolvers();
    const task = (id, name = 'sync') => ({ id, name, runCount: 0 });
    const first = task(1);
    const second = task(2);
    const third = task(3);
    const other = task(4, 'cleanup');
    const calls = [];
    planner.invoke = async (job) => {
      calls.push(job.id);
      if (job === first) await hold.promise;
      return job.id;
    };

    const running = planner.execute(first);
    await planner.execute(second);
    await planner.execute(third);
    await planner.execute(other);
    assert.deepStrictEqual(calls, [1, 4]);
    assert.strictEqual(second.success, false);
    assert.match(second.error.message, size ? /timeout/ : /full/);
    assert.strictEqual(third.success, false);
    assert.strictEqual(other.success, true);
    hold.resolve();
    await running;
    await planner.execute(second);
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.error, null);
    assert.strictEqual(second.result, 2);
    assert.strictEqual(second.runCount, 2);
    assert.strictEqual(planner.topics.size, 0);
  });
}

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
