'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fsp = require('node:fs').promises;
const { setTimeout: delay } = require('node:timers/promises');

const files = require('./helpers/files.js');
const { quiet } = require('./helpers/host.js');
const { Planner } = require('../lib/planner.js');
const { WorkerPool } = require('../lib/pool.js');

const CONFIG = { concurrency: 5, size: 20, timeout: 1000 };
const OPTIONS = { applications: new Map(), console: quiet };

const dirs = [];

const makeDir = async () => {
  const dir = await files.makeDir();
  dirs.push(dir);
  return dir;
};

after(async () => {
  for (const dir of dirs) await files.removeDir(dir);
});

const createPlanner = async (dir = makeDir()) =>
  new Planner(await dir, CONFIG, OPTIONS);

for (const size of [0, 1]) {
  test(`scheduler - a refusal keeps the active slot, ${size}`, async (t) => {
    const config = { concurrency: 1, size, timeout: 10 };
    const planner = await new Planner(await makeDir(), config, OPTIONS);
    const hold = Promise.withResolvers();
    planner.open();
    t.after(() => planner.close());
    const add = (id, name = 'sync') => {
      planner.restore({ id, name, every: '1d' });
      return planner.tasks.get(id);
    };
    const first = add('first');
    const second = add('second');
    const third = add('third');
    const other = add('other', 'cleanup');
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
    assert.deepStrictEqual(calls, ['first', 'other']);
    assert.strictEqual(second.success, false);
    assert.match(second.error.message, size ? /timeout/ : /full/);
    assert.strictEqual(third.success, false);
    assert.strictEqual(other.success, true);
    hold.resolve();
    await running;
    await planner.execute(second);
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.error, null);
    assert.strictEqual(second.result, 'second');
    assert.strictEqual(second.runCount, 1);
    assert.strictEqual(planner.topics.count, 0);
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

test('lib/planner - only the id of a task names its file', async () => {
  const dir = await makeDir();
  const outside = path.join(dir, 'package.json');
  const tasks = path.join(dir, 'tasks');
  await fsp.mkdir(tasks);
  await fsp.writeFile(outside, '{}');
  const task = { app: 'app', name: 'own', every: '1d', args: {}, run: 'lib.a' };
  const write = (name, id) =>
    fsp.writeFile(path.join(tasks, name), JSON.stringify({ id, ...task }));
  await write('own.json', 'own');
  await write('wrong.json', '../package');
  const other = path.join(tasks, 'other.json');
  await fsp.writeFile(other, 'damaged');
  const planner = await createPlanner(tasks);
  assert.deepStrictEqual([...planner.tasks.keys()], ['own']);
  const nested = path.join(outside, '..', 'package');
  for (const id of ['../package', nested, 'other', '', undefined]) {
    await planner.remove(id);
  }
  await fsp.access(outside);
  await fsp.access(other);
  // A file written by hand can name its task as it likes
  await planner.remove('own');
  const left = await fsp.readdir(tasks);
  assert.deepStrictEqual(left.sort(), ['other.json', 'wrong.json']);
});

test('lib/planner - remove non-existent id should not throw', async () => {
  const planner = await createPlanner();
  await assert.doesNotReject(() => planner.remove('nonexistent-id'));
  await planner.stop();
});

const LONG = 'lib/planner - an interval over the timer limit runs on time';
test(LONG, async (t) => {
  const MAX_TIMER_MS = 2 ** 31 - 1;
  const DAY = 24 * 60 * 60 * 1000;
  const planner = await createPlanner();
  let runs = 0;
  planner.invoke = async () => {
    runs++;
  };
  planner.open();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = t.mock.method(global, 'setTimeout');
  const task = { app: 'app', name: 'month', every: '30d', args: {} };
  await planner.add({ ...task, run: 'lib.month' });
  t.mock.timers.tick(MAX_TIMER_MS);
  assert.strictEqual(runs, 0);
  t.mock.timers.tick(30 * DAY - MAX_TIMER_MS - 1);
  assert.strictEqual(runs, 0);
  t.mock.timers.tick(1);
  assert.strictEqual(runs, 1);
  for (const { arguments: args } of schedule.mock.calls) {
    assert.ok(args[1] <= MAX_TIMER_MS, `${args[1]}`);
  }
  await planner.stop();
});

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// Thursday, 17 December 2026: nextEvent counts days in UTC
const THURSDAY = Date.UTC(2026, 11, 17);

// Give file operations real time to finish while the planner clock is mocked,
// until of Metautil would wait for the mocked one
const settle = async (check) => {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (await check()) return true;
    await delay(5);
  }
  return false;
};

const mockPlanner = async (t, now, dir = makeDir(), open = true) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const errors = [];
  const error = (message) => errors.push(`${message}`);
  const options = { ...OPTIONS, console: { ...quiet, error } };
  const planner = await new Planner(await dir, CONFIG, options);
  const runs = [];
  planner.invoke = async () => {
    runs.push(Date.now());
  };
  if (open) planner.open();
  return { planner, runs, errors };
};

const isEmpty = async (dir) => (await fsp.readdir(dir)).length === 0;

const once = (every) => ({ app: 'app', name: 'once', every, args: {} });

test('lib/planner - 120m and 2h fire at the same time', async (t) => {
  const { planner, runs } = await mockPlanner(t, THURSDAY);
  t.after(() => planner.close());
  const first = await planner.add({ ...once('120m'), name: 'minutes' });
  const second = await planner.add({ ...once('2h'), name: 'hours' });
  assert.ok(first && second);
  t.mock.timers.tick(2 * HOUR - 1);
  assert.deepStrictEqual(runs, []);
  t.mock.timers.tick(1);
  const due = THURSDAY + 2 * HOUR;
  assert.deepStrictEqual(runs, [due, due]);
});

test('lib/planner - a future task starts at the minute boundary', async (t) => {
  const due = THURSDAY + 12 * HOUR + MINUTE;
  const { planner, runs } = await mockPlanner(t, due - 29875);
  t.after(() => planner.close());
  const id = await planner.add(once('12:01'));
  assert.ok(id);
  t.mock.timers.tick(29874);
  assert.deepStrictEqual(runs, []);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(runs, [due]);
  assert.ok(await settle(() => isEmpty(planner.path)));
});

test('lib/planner - a broken file keeps its id, others load', async (t) => {
  const dir = await makeDir();
  const id = '2026-12-17-id-1';
  const data = JSON.stringify({ ...once('1h'), id, run: 'lib.job' });
  const first = '2026-12-17-id-0.json';
  const last = '2026-12-17-id-2.json';
  await fsp.writeFile(path.join(dir, first), '{');
  const file = path.join(dir, `${id}.json`);
  await fsp.writeFile(file, data);
  await fsp.writeFile(path.join(dir, last), '{');
  const { planner, errors } = await mockPlanner(t, THURSDAY, dir);
  assert.ok(planner.tasks.has(id));
  for (const name of [first, last]) {
    assert.ok(errors.some((message) => message.includes(name)));
    assert.strictEqual(await fsp.readFile(path.join(dir, name), 'utf8'), '{');
  }
  const next = await planner.add({ ...once('1h'), run: 'lib.next' });
  assert.strictEqual(next, '2026-12-17-id-3');
  assert.strictEqual(await fsp.readFile(file, 'utf8'), data);
});

test('lib/planner - add never overwrites an existing file', async (t) => {
  const dir = await makeDir();
  const { planner, errors } = await mockPlanner(t, THURSDAY, dir);
  const file = path.join(dir, '2026-12-17-id-0.json');
  await fsp.writeFile(file, 'occupied');
  const id = await planner.add({ ...once('1h'), run: 'lib.job' });
  assert.strictEqual(await fsp.readFile(file, 'utf8'), 'occupied');
  assert.strictEqual(id, '');
  assert.match(errors[0], /EEXIST/);
  assert.strictEqual(planner.tasks.size, 0);
});

test('lib/planner - a failed write registers nothing', async (t) => {
  const dir = await makeDir();
  const { planner, errors, runs } = await mockPlanner(t, THURSDAY, dir);
  await fsp.rmdir(dir);
  const id = await planner.add({ ...once('00:00'), run: 'lib.job' });
  assert.strictEqual(id, '');
  assert.match(errors[0], /ENOENT/);
  assert.strictEqual(planner.tasks.size, 0);
  assert.deepStrictEqual(runs, []);
});

const busyPlanner = async (t, size) => {
  const now = THURSDAY + 10.5 * HOUR + MINUTE - 500;
  const state = await mockPlanner(t, now);
  const { planner } = state;
  const options = { concurrency: 1, size, timeout: 1000 };
  planner.topics.take('once', undefined, options);
  const queue = planner.topics.get('once');
  const id = await planner.add({ ...once('10:30'), run: 'lib.once' });
  const task = planner.tasks.get(id);
  return { ...state, queue, id, task };
};

const reopen = async (dir) => {
  const planner = await createPlanner(dir);
  const runs = [];
  planner.invoke = async (task) => runs.push(task.id);
  planner.open();
  assert.ok(await settle(() => isEmpty(dir)));
  return runs;
};

const busyPool = async (t, every = '10:30') => {
  const now = THURSDAY + 10.5 * HOUR + MINUTE - 500;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const pool = new WorkerPool({ size: 1, timeout: 100 });
  const calls = [];
  const call = async (unit, method) => calls.push(method);
  const links = new Map([['worker', { call }]]);
  const app = { pool, links, config: { workers: { timeout: 100 } } };
  const applications = new Map([['app', app]]);
  const options = { applications, console: quiet };
  const planner = await new Planner(await makeDir(), CONFIG, options);
  const id = await planner.add({ ...once(every), run: 'lib.job' });
  const task = planner.tasks.get(id);
  planner.open();
  return { planner, pool, calls, task, id };
};

test('lib/planner - retry a one-time task after a pool timeout', async (t) => {
  const { planner, pool, calls, task, id } = await busyPool(t);
  t.mock.timers.tick(100);
  assert.ok(await settle(() => !task.executing));
  assert.strictEqual(task.runCount, 0);
  assert.strictEqual(task.lastStart, 0);
  assert.strictEqual(planner.topics.count, 0);
  const file = path.join(planner.path, `${id}.json`);
  assert.strictEqual(JSON.parse(await fsp.readFile(file, 'utf8')).due, true);
  pool.add('worker');
  t.mock.timers.tick(999);
  assert.deepStrictEqual(calls, []);
  t.mock.timers.tick(1);
  assert.ok(await settle(() => isEmpty(planner.path)));
  assert.deepStrictEqual(calls, ['run']);
  assert.strictEqual(task.runCount, 1);
  assert.strictEqual(planner.tasks.size, 0);
});

test('lib/planner - a job that throws ENOTHREAD runs once', async (t) => {
  const { planner, runs } = await mockPlanner(t, THURSDAY);
  planner.invoke = async (task) => {
    runs.push(task.id);
    const error = new Error('No thread available');
    error.code = 'ENOTHREAD';
    throw error;
  };
  const id = await planner.add({ ...once('00:00'), run: 'lib.job' });
  assert.ok(await settle(() => isEmpty(planner.path)));
  assert.deepStrictEqual(runs, [id]);
});

for (const action of ['close', 'remove']) {
  test(`lib/planner - ${action} while waiting for a worker`, async (t) => {
    const { planner, pool, calls, task, id } = await busyPool(t);
    if (action === 'close') await planner.close();
    else await planner.remove(id);
    pool.add('worker');
    t.mock.timers.tick(HOUR);
    assert.ok(await settle(() => !task.executing));
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(task.timer, null);
    const expected = action === 'close' ? [id] : [];
    assert.deepStrictEqual(await reopen(planner.path), expected);
  });
}

test('lib/planner - a pool refusal skips one interval', async (t) => {
  const { planner, pool, calls, task } = await busyPool(t, '1h');
  t.mock.timers.tick(HOUR);
  t.mock.timers.tick(100);
  assert.ok(await settle(() => !task.executing));
  assert.strictEqual(task.runCount, 0);
  pool.add('worker');
  t.mock.timers.tick(HOUR - 1);
  assert.deepStrictEqual(calls, []);
  t.mock.timers.tick(1);
  assert.ok(await settle(() => task.runCount === 1));
  assert.deepStrictEqual(calls, ['run']);
  await planner.stop();
});

test('lib/planner - a task waiting at close runs on restart', async (t) => {
  const { planner, runs, queue, id, task } = await busyPlanner(t, 1);
  assert.ok(await settle(() => queue.pending === 1));
  planner.close();
  planner.topics.leave('once');
  assert.ok(await settle(() => !task.executing));
  assert.deepStrictEqual(runs, []);
  assert.strictEqual(task.runCount, 0);
  assert.ok(queue.empty);
  assert.deepStrictEqual(await fsp.readdir(planner.path), [`${id}.json`]);
  t.mock.timers.tick(HOUR);
  assert.deepStrictEqual(await reopen(planner.path), [id]);
});

for (const size of [0, 1]) {
  const reason = size ? 'timeout' : 'full queue';
  test(`lib/planner - retry a one-time task after a ${reason}`, async (t) => {
    const { planner, runs, task, errors } = await busyPlanner(t, size);
    if (size) t.mock.timers.tick(1000);
    assert.ok(await settle(() => task?.timer));
    assert.match(errors[0], size ? /timeout/ : /queue is full/);
    assert.strictEqual(task.runCount, 0);
    planner.topics.leave('once');
    t.mock.timers.tick(999);
    assert.deepStrictEqual(runs, []);
    t.mock.timers.tick(1);
    assert.ok(await settle(() => isEmpty(planner.path)));
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(task.runCount, 1);
    assert.strictEqual(planner.tasks.size, 0);
  });
}

test('lib/planner - a refused task survives a restart', async (t) => {
  const { planner, runs, id } = await busyPlanner(t, 0);
  assert.ok(await settle(() => planner.tasks.get(id)?.timer));
  planner.close();
  planner.topics.leave('once');
  t.mock.timers.tick(HOUR);
  assert.deepStrictEqual(runs, []);
  assert.deepStrictEqual(await reopen(planner.path), [id]);
});

test('lib/planner - a failed due update leaves the task intact', async (t) => {
  const fail = async () => {
    throw new Error('Cannot rename');
  };
  t.mock.method(fsp, 'rename', fail, { times: 1 });
  const { planner, task, id, errors } = await busyPlanner(t, 0);
  assert.ok(await settle(() => task.timer));
  assert.match(errors.at(-1), /Cannot rename/);
  assert.deepStrictEqual(await fsp.readdir(planner.path), [`${id}.json`]);
  t.mock.timers.tick(1000);
  await planner.close();
  assert.deepStrictEqual(await reopen(planner.path), [id]);
});

test('lib/planner - close saves a task before a place is free', async (t) => {
  const { planner, queue, id } = await busyPlanner(t, 1);
  await planner.close();
  assert.strictEqual(queue.pending, 1);
  t.mock.timers.tick(HOUR);
  assert.deepStrictEqual(await reopen(planner.path), [id]);
});

test('lib/planner - a removed waiter gives its place back', async (t) => {
  const { planner, runs, queue, id, task } = await busyPlanner(t, 1);
  assert.ok(await settle(() => queue.pending === 1));
  await planner.remove(id);
  planner.topics.leave('once');
  assert.ok(await settle(() => !task.executing));
  assert.deepStrictEqual(runs, []);
  assert.ok(queue.empty);
  assert.strictEqual(planner.topics.count, 0);
  assert.ok(await isEmpty(planner.path));
});

test('lib/planner - a time of day runs once and is removed', async (t) => {
  const dir = await makeDir();
  const { planner, runs } = await mockPlanner(t, THURSDAY + 9 * HOUR, dir);
  const id = await planner.add({ ...once('10:30'), run: 'lib.once' });
  assert.deepStrictEqual(await fsp.readdir(dir), [`${id}.json`]);
  t.mock.timers.tick(90 * MINUTE - 1);
  assert.strictEqual(runs.length, 0);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(runs, [THURSDAY + 10.5 * HOUR]);
  assert.strictEqual(await settle(() => isEmpty(dir)), true);
  assert.strictEqual(planner.tasks.size, 0);
  t.mock.timers.tick(48 * HOUR);
  assert.strictEqual(runs.length, 1);
});

test('lib/planner - a task due this minute runs at once', async (t) => {
  const dir = await makeDir();
  const now = THURSDAY + 10.5 * HOUR + 20000;
  const { planner, runs } = await mockPlanner(t, now, dir);
  await planner.add({ ...once('10:30'), run: 'lib.once' });
  assert.deepStrictEqual(runs, [now]);
  assert.strictEqual(await settle(() => isEmpty(dir)), true);
  assert.strictEqual(planner.tasks.size, 0);
});

test('lib/planner - a task of another day waits for its day', async (t) => {
  const dir = await makeDir();
  const { planner, runs } = await mockPlanner(t, THURSDAY + 9 * HOUR, dir);
  await planner.add({ ...once('Fri 10:30'), run: 'lib.once' });
  t.mock.timers.tick(15 * HOUR);
  assert.strictEqual(runs.length, 0);
  t.mock.timers.tick(10.5 * HOUR - 1);
  assert.strictEqual(runs.length, 0);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(runs, [THURSDAY + 34.5 * HOUR]);
  assert.strictEqual(await settle(() => isEmpty(dir)), true);
});

test('lib/planner - a restored task in the past is removed', async (t) => {
  const dir = await makeDir();
  const id = '2026-12-17-id-0';
  const task = { ...once('10:30'), id, run: 'lib.once' };
  await fsp.writeFile(path.join(dir, `${id}.json`), JSON.stringify(task));
  const now = THURSDAY + 11 * HOUR;
  const { planner, runs, errors } = await mockPlanner(t, now, dir);
  assert.strictEqual(planner.tasks.has(id), false);
  assert.strictEqual(await settle(() => isEmpty(dir)), true);
  assert.strictEqual(runs.length, 0);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /The time has passed/);
});

test('lib/planner - an interval repeats and keeps its file', async (t) => {
  const dir = await makeDir();
  const { planner, runs } = await mockPlanner(t, THURSDAY, dir);
  const id = await planner.add({ ...once('1h'), run: 'lib.every' });
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(HOUR);
    await settle(() => runs.length === i);
  }
  const hours = runs.map((time) => (time - THURSDAY) / HOUR);
  assert.deepStrictEqual(hours, [1, 2, 3]);
  assert.deepStrictEqual(await fsp.readdir(dir), [`${id}.json`]);
  await planner.stop();
});

test('lib/planner - a stored task waits for the planner to open', async (t) => {
  const dir = await makeDir();
  const id = '2026-12-17-id-0';
  const task = { ...once('10:30'), id, run: 'lib.once' };
  await fsp.writeFile(path.join(dir, `${id}.json`), JSON.stringify(task));
  const now = THURSDAY + 10.5 * HOUR + 20000;
  const { planner, runs, errors } = await mockPlanner(t, now, dir, false);
  assert.strictEqual(runs.length, 0);
  planner.open();
  assert.deepStrictEqual(runs, [now]);
  assert.strictEqual(await settle(() => isEmpty(dir)), true);
  assert.deepStrictEqual(errors, []);
});

test('lib/planner - close stops the timers and keeps the files', async (t) => {
  const dir = await makeDir();
  const { planner, runs } = await mockPlanner(t, THURSDAY, dir);
  const hold = Promise.withResolvers();
  planner.invoke = async () => {
    runs.push(Date.now());
    await hold.promise;
  };
  const every = await planner.add({ ...once('1h'), run: 'lib.every' });
  const later = await planner.add({ ...once('10:30'), run: 'lib.once' });
  t.mock.timers.tick(HOUR);
  assert.strictEqual(runs.length, 1);
  planner.close();
  const added = await planner.add({ ...once('2h'), run: 'lib.added' });
  hold.resolve();
  await settle(() => !planner.tasks.get(every).executing);
  t.mock.timers.tick(48 * HOUR);
  assert.strictEqual(runs.length, 1);
  const files = (await fsp.readdir(dir)).toSorted();
  const ids = [every, later, added].map((id) => `${id}.json`).toSorted();
  assert.deepStrictEqual(files, ids);
});

test('lib/planner - arguments of a task stay on one line', async (t) => {
  const { planner, errors } = await mockPlanner(t, THURSDAY);
  planner.invoke = async ({ args }) => {
    throw new Error(`No room ${args.name}`);
  };
  const args = { name: `a\r\n\x9b2K\u2028${'x'.repeat(5000)}` };
  const id = await planner.add({ ...once('1h'), args, run: 'lib.every' });
  t.mock.timers.tick(HOUR);
  await settle(() => errors.length === 1);
  planner.fail(planner.tasks.get(id), 'No thread');
  const lines = errors.map((message) => message.split('\n')[0]);
  assert.ok(lines[0].startsWith('Error: No room a\\u{d}\\u{a}\\u{9b}2K'));
  assert.ok(lines[1].startsWith(`No thread, can't execute: once (${id})`));
  for (const line of lines) {
    assert.ok(!/[\p{Cc}\p{Zl}]/u.test(line), line);
    assert.ok(line.length < 1100, `${line.length}`);
  }
  await planner.stop();
});
