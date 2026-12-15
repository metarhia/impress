'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { delay, nowDate } = require('metautil');
const app = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const { call, result } = require('./helpers/services-harness.js');

const LIMIT_MS = 30000;

const writeApp = async (files, workers = app.WORKERS) => {
  const port = await app.reservePort();
  const api = { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] };
  const dir = await app.writeApp({
    'config/server.js': toSection({ api }),
    'config/workers.js': toSection(workers),
    ...files,
  });
  return { dir, port };
};

const withApp = async (files, check, workers) => {
  const { dir, port } = await writeApp(files, workers);
  const running = app.spawnApp(dir);
  try {
    await app.started(running, LIMIT_MS);
    await check({ dir, port, running });
  } finally {
    await app.stopApp(running);
    await app.removeApp(dir);
  }
};

const readLines = async (dir, name) => {
  const text = await fsp.readFile(path.join(dir, name), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean);
};

const publicMethod = (body) =>
  `({ access: 'public', method: async (args) => { ${body} } });`;

// Jobs of the pool under the rules of calls
const JOBS = {
  'lib/jobs.js': `({
    double: ({ n }) => n * 2,
    wait: async (args, { signal }) => {
      const file = node.path.join(process.cwd(), 'jobs.txt');
      const fs = node.fs.promises;
      const started = Date.now();
      await fs.appendFile(file, 'started\\n');
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
      });
      const elapsed = Date.now() - started;
      await fs.appendFile(file, \`\${signal.reason.code} \${elapsed}\\n\`);
    },
    slow: async ({ name, ms }) => {
      const file = node.path.join(process.cwd(), 'slow.txt');
      const fs = node.fs.promises;
      await fs.appendFile(file, \`start \${name}\\n\`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      await fs.appendFile(file, \`end \${name}\\n\`);
    },
  })`,
  'api/jobs/double.js': publicMethod(
    `return application.invoke({ method: 'lib.jobs.double', args });`,
  ),
  'api/jobs/slow.js': publicMethod(`
    const exclusive = args.exclusive !== false;
    const job = { method: 'lib.jobs.slow', args, exclusive };
    return application.invoke(job).then(() => 'done', (error) => error.message);
  `),
  'api/jobs/wait.js': publicMethod(`
    const job = application.invoke({ method: 'lib.jobs.wait', args: {} });
    job.catch(() => {});
    return 'queued';
  `),
};

const POOL = { ...app.WORKERS, pool: 1 };

test('restart app - a synchronous job runs on the pool', async () => {
  await withApp(
    JOBS,
    async ({ port }) => {
      const reply = await call(port, 'jobs/double', { n: 21 });
      assert.strictEqual(JSON.parse(reply.text).result, 42, reply.text);
    },
    POOL,
  );
});

test('restart app - a job reads its signal, timeout and grace', async () => {
  const timed = { ...POOL, timeout: 200 };
  await withApp(
    JOBS,
    async ({ dir, port }) => {
      await call(port, 'jobs/wait');
      const isAborted = async () => (await readLines(dir, 'jobs.txt'))[1];
      const aborted = await app.until(isAborted, 3000);
      assert.match(`${aborted}`, /^ETIMEOUT \d+$/);
    },
    timed,
  );
  const graceful = {
    ...JOBS,
    'config/services.js': toSection({ grace: 300 }),
  };
  const { dir, port } = await writeApp(graceful, POOL);
  try {
    const running = app.spawnApp(dir);
    await app.started(running, LIMIT_MS);
    await call(port, 'jobs/wait');
    const isStarted = async () => (await readLines(dir, 'jobs.txt')).length;
    assert.ok(await app.until(isStarted, 3000));
    app.requestStop(running.child);
    const code = await app.exited(running, LIMIT_MS);
    assert.strictEqual(code, 0, app.plain(running.state.output));
    const [, line] = await readLines(dir, 'jobs.txt');
    const [reason, elapsed] = `${line}`.split(' ');
    assert.strictEqual(reason, '503', line);
    assert.ok(Number(elapsed) >= 280, line);
  } finally {
    await app.removeApp(dir);
  }
});

test('restart app - an exclusive job holds its worker to the end', async () => {
  const timed = { ...POOL, timeout: 200 };
  await withApp(
    JOBS,
    async ({ dir, port }) => {
      const late = await result(port, 'jobs/slow', { name: 'a', ms: 1000 });
      assert.match(`${late.result}`, /Timeout/);
      const next = await result(port, 'jobs/slow', { name: 'b', ms: 0 });
      assert.strictEqual(next.result, 'done');
      const lines = await readLines(dir, 'slow.txt');
      assert.deepStrictEqual(lines, ['start a', 'end a', 'start b', 'end b']);
    },
    timed,
  );
});

test('restart app - an exclusive job waits for shared ones', async () => {
  const { dir, port } = await writeApp(JOBS, { ...POOL, wait: 5000 });
  const running = app.spawnApp(dir);
  try {
    await app.started(running, LIMIT_MS);
    const shared = { name: 'a', ms: 400, exclusive: false };
    const first = result(port, 'jobs/slow', shared);
    const isStarted = async () => (await readLines(dir, 'slow.txt')).length;
    assert.ok(await app.until(isStarted, 3000));
    const second = result(port, 'jobs/slow', { ...shared, name: 'b' });
    const hasBoth = async () => (await readLines(dir, 'slow.txt')).length > 1;
    assert.ok(await app.until(hasBoth, 3000));
    const alone = await result(port, 'jobs/slow', { name: 'c', ms: 0 });
    assert.strictEqual(alone.result, 'done');
    await Promise.all([first, second]);
    const lines = await readLines(dir, 'slow.txt');
    assert.deepStrictEqual(lines.slice(0, 2), ['start a', 'start b']);
    assert.deepStrictEqual(lines.slice(2, 4).toSorted(), ['end a', 'end b']);
    assert.deepStrictEqual(lines.slice(4), ['start c', 'end c']);
  } finally {
    await app.stopApp(running);
    await app.removeApp(dir);
  }
});

// Tasks of the scheduler write their names down
const TASKS = {
  'lib/tasks.js': `({
    mark: async ({ name }) => {
      const file = node.path.join(process.cwd(), 'tasks.txt');
      await node.fs.promises.appendFile(file, \`\${name}\\n\`);
    },
  })`,
  'api/tasks/every.js': publicMethod(`
    const task = { name: 'tick', every: '1s', run: 'lib.tasks.mark' };
    return application.scheduler.add({ ...task, args: { name: 'tick' } });
  `),
  'api/tasks/hold.js': publicMethod(`
    const file = node.path.join(process.cwd(), 'held.txt');
    await node.fs.promises.writeFile(file, 'held');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return 'held';
  `),
};

// A one-off task at the time of day of this minute in UTC, written before
// the start. Close to the end of the minute it waits for the next one.
const writeDueTask = async (dir) => {
  const second = new Date().getUTCSeconds();
  if (second > 45) await delay((61 - second) * 1000);
  const now = new Date();
  const every = `${now.getUTCHours()}:${now.getUTCMinutes()}`;
  const id = `${nowDate()}-id-0`;
  const args = { name: 'due' };
  const run = 'lib.tasks.mark';
  const task = { id, app: dir, name: 'due', every, args, run };
  const tasks = path.join(dir, 'tasks');
  await fsp.mkdir(tasks);
  await fsp.writeFile(path.join(tasks, `${id}.json`), JSON.stringify(task));
};

test('restart app - a task due at the start runs after the start', async () => {
  const { dir } = await writeApp(TASKS, POOL);
  try {
    await writeDueTask(dir);
    const running = app.spawnApp(dir);
    try {
      await app.started(running, LIMIT_MS);
      const isDone = async () => (await readLines(dir, 'tasks.txt')).length;
      const done = await app.until(isDone, 5000);
      const output = app.plain(running.state.output);
      assert.ok(done, output);
      assert.doesNotMatch(output, /No application/);
      const files = await fsp.readdir(path.join(dir, 'tasks'));
      assert.deepStrictEqual(files, []);
    } finally {
      await app.stopApp(running);
    }
  } finally {
    await app.removeApp(dir);
  }
});

test('restart app - no task runs while the server stops', async () => {
  const workers = { ...POOL, wait: 200 };
  const { dir, port } = await writeApp(TASKS, workers);
  try {
    const running = app.spawnApp(dir);
    await app.started(running, LIMIT_MS);
    await call(port, 'tasks/every');
    const isTicked = async () => (await readLines(dir, 'tasks.txt')).length;
    assert.ok(await app.until(isTicked, 5000), running.state.output);
    call(port, 'tasks/hold').catch(() => {});
    const isHeld = async () => (await readLines(dir, 'held.txt')).length;
    assert.ok(await app.until(isHeld, 3000), running.state.output);
    app.requestStop(running.child);
    const code = await app.exited(running, LIMIT_MS);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    const stopping = output.slice(output.indexOf('Graceful shutdown'));
    assert.doesNotMatch(stopping, /No thread available|shutting down/);
    const files = await fsp.readdir(path.join(dir, 'tasks'));
    assert.strictEqual(files.length, 1);
  } finally {
    await app.removeApp(dir);
  }
});
