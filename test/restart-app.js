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

const answer = async (port, method) => {
  const reply = await call(port, method).catch(() => null);
  if (reply?.status !== 200) return null;
  return JSON.parse(reply.text).result;
};

const publicMethod = (body) =>
  `({ access: 'public', method: async (args) => { ${body} } });`;

// Each start and ready is written down, fail.txt holds the number of
// starts to fail
const BOOT = {
  'lib/boot/start.js': `async () => {
    const fs = node.fs.promises;
    const file = (name) => node.path.join(process.cwd(), name);
    await fs.appendFile(file('starts.txt'), \`\${Date.now()}\\n\`);
    application.once('ready', () => {
      node.fs.appendFileSync(file('ready.txt'), 'ready\\n');
    });
    const left = Number(await fs.readFile(file('fail.txt'), 'utf8')
      .catch(() => '0'));
    if (left === 0) return;
    await fs.writeFile(file('fail.txt'), \`\${left - 1}\`);
    throw new Error('Start failed on purpose');
  };`,
  'api/crash/now.js': publicMethod(`
    const file = node.path.join(process.cwd(), 'fail.txt');
    await node.fs.promises.writeFile(file, \`\${args.fails}\`);
    setTimeout(() => process.exit(3), 20);
    return 'crash';
  `),
  'api/crash/ping.js': publicMethod(`return 'pong';`),
};

test('restart app - a failed restart is retried after a pause', async () => {
  await withApp(BOOT, async ({ dir, port, running }) => {
    await call(port, 'crash/now', { fails: 2 });
    const restarted = async () =>
      (await readLines(dir, 'starts.txt')).length === 4;
    assert.ok(await app.until(restarted, 10000, 100), running.state.output);
    const isServed = async () => {
      const reply = await answer(port, 'crash/ping');
      return reply === 'pong';
    };
    const served = await app.until(isServed, 5000, 100);
    const output = app.plain(running.state.output);
    assert.ok(served, output);
    const starts = (await readLines(dir, 'starts.txt')).map(Number);
    // The two restarts after a start that failed at once wait a second
    assert.ok(starts[2] - starts[1] >= 900, `${starts}`);
    assert.ok(starts[3] - starts[2] >= 900, `${starts}`);
    const failures = output.split('Start failed on purpose').length - 1;
    assert.ok(failures >= 2, output);
    // The thread started again learns that the others run
    const isReady = async () => {
      const lines = await readLines(dir, 'ready.txt');
      return lines.length === 2;
    };
    assert.ok(await app.until(isReady, 3000));
    assert.strictEqual(running.child.exitCode, null);
  });
});

test('restart app - a thread failing while stopping stays down', async () => {
  const files = {
    ...BOOT,
    'lib/boot/stop.js': 'async () => { process.exit(3); }',
  };
  const { dir } = await writeApp(files);
  try {
    const running = app.spawnApp(dir);
    await app.started(running, LIMIT_MS);
    app.requestStop(running.child);
    const code = await app.exited(running, LIMIT_MS);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    assert.doesNotMatch(output, /graceful shutdown timeout/);
    assert.strictEqual((await readLines(dir, 'starts.txt')).length, 1);
  } finally {
    await app.removeApp(dir);
  }
});

test('restart app - a warning at start does not stop the start', async () => {
  const files = {
    'lib/warn/start.js': `async () => {
      process.emitWarning('Something is deprecated', 'DeprecationWarning');
      await metarhia.metautil.delay(50);
    };`,
    'api/warn/ping.js': publicMethod(`return 'pong';`),
  };
  await withApp(files, async ({ port, running }) => {
    assert.strictEqual(await answer(port, 'warn/ping'), 'pong');
    const output = app.plain(running.state.output);
    assert.match(output, /Something is deprecated/);
  });
});

test('restart app - the sandbox application emits ready', async () => {
  const files = {
    'lib/ready/start.js': `async () => {
      application.once('ready', () => {
        const file = node.path.join(process.cwd(), 'ready.txt');
        node.fs.writeFileSync(file, application.worker.id);
      });
    };`,
  };
  await withApp(files, async ({ dir, running }) => {
    const isReady = async () => (await readLines(dir, 'ready.txt')).length;
    const ready = await app.until(isReady, 3000);
    assert.ok(ready, app.plain(running.state.output));
  });
});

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

const START = 'restart app - the start timeout covers all applications';
test(START, async () => {
  const lifecycle = { start: 5000, stop: 1000, watch: 100, test: 10000 };
  const dir = await app.writeApp({
    '.applications': '.\nother\n',
    'config/workers.js': toSection(POOL),
    'config/lifecycle.js': toSection(lifecycle),
    'lib/boot/start.js': `async () => {
      application.once('ready', () => {
        const file = node.path.join(process.cwd(), 'ready.txt');
        const first = !node.fs.existsSync(file);
        node.fs.appendFileSync(file, 'ready\\n');
        if (first) process.exit(3);
      });
    };`,
    'other/lib/boot/start.js': 'async () => new Promise(() => {});',
  });
  try {
    const config = path.join(dir, 'config');
    await fsp.cp(config, path.join(dir, 'other', 'config'), {
      recursive: true,
    });
    const running = app.spawnApp(dir);
    const code = await app.exited(running, 8000);
    const output = app.plain(running.state.output);
    assert.deepStrictEqual(await readLines(dir, 'ready.txt'), [
      'ready',
      'ready',
    ]);
    assert.strictEqual(code, 1, output);
  } finally {
    await app.removeApp(dir);
  }
});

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

test('restart app - a job runs only code of the application', async () => {
  const files = {
    ...JOBS,
    'api/jobs/any.js': publicMethod(`
      const show = (error) => error.message;
      return application.invoke(args).then((result) => ({ result }), show);
    `),
  };
  const none = 'Handler not found';
  const wrong = 'Arguments of a job must be an object';
  const args = { n: 2 };
  const cases = [
    [{ method: 'lib.jobs.double', args }, { result: 4 }],
    [{ method: 'node.os.hostname', args }, none],
    [{ method: 'process.uptime', args }, none],
    [{ method: 'application.introspect', args }, none],
    [{ method: 'lib.jobs.double.call', args }, none],
    [{ method: 'lib.constructor', args }, none],
    [{ method: 'lib.jobs', args }, none],
    [{ method: 'lib.jobs.none.name', args }, none],
    [{ args }, none],
    [{ method: 'lib.jobs.double', args: 'text' }, wrong],
    [{ method: 'lib.jobs.double', args: [1] }, wrong],
    [{ method: 'lib.jobs.double', args: null }, wrong],
  ];
  await withApp(
    files,
    async ({ port }) => {
      for (const [job, expected] of cases) {
        const reply = await call(port, 'jobs/any', job);
        const { result: answered } = JSON.parse(reply.text);
        assert.deepStrictEqual(answered, expected, JSON.stringify(job));
      }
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
