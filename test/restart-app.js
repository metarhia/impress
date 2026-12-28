'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { delay, nowDate } = require('metautil');
const app = require('./helpers/app.js');
const { writeCert } = require('./helpers/cert.js');
const { removeDir } = require('./helpers/files.js');
const { toSection, publicMethod } = require('./helpers/section.js');
const { call, result } = require('./helpers/services-harness.js');

const LIMIT_MS = 30000;

const withApp = async (files, check, workers = app.WORKERS, prepare = null) => {
  const port = await app.reservePort();
  const dir = await app.writeApp({
    'config/server.js': toSection(app.httpGroup(port)),
    'config/workers.js': toSection(workers),
    ...files,
  });
  const run = (running) => check({ dir, port, running });
  await app.useApp(dir, run, { limitMs: LIMIT_MS, prepare });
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
  await withApp(files, async ({ dir, running }) => {
    app.requestStop(running.child);
    const code = await app.exited(running, LIMIT_MS);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    assert.doesNotMatch(output, /graceful shutdown timeout/);
    assert.strictEqual((await readLines(dir, 'starts.txt')).length, 1);
  });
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

const LEAVE = {
  'api/thread/leave.js': publicMethod(`
    setTimeout(() => process.exit(0), 20);
    return 'leave';
  `),
};

test('restart app - shutdown cancels delayed restarts', async () => {
  const lifecycle = { start: 10000, stop: 300, watch: 100, test: 10000 };
  const files = { ...LEAVE, 'config/lifecycle.js': toSection(lifecycle) };
  await withApp(files, async ({ port, running }) => {
    await call(port, 'thread/leave');
    const ended = () => running.state.output.includes('is started again');
    assert.ok(await app.until(ended, 5000, 10), running.state.output);
    app.requestStop(running.child);
    const code = await app.exited(running, 5000);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    assert.doesNotMatch(output, /graceful shutdown timeout/);
  });
});

const writeTwoThreads = async (files) => {
  const first = await app.reservePort();
  const second = await app.reservePort();
  const group = app.httpGroup(0, { ports: [first, second] });
  const server = { 'config/server.js': toSection(group) };
  const dir = await app.writeApp({ ...server, ...BOOT, ...LEAVE, ...files });
  return { dir, first, second };
};

const isServed = async (port) => {
  const reply = await answer(port, 'crash/ping');
  return reply === 'pong';
};

// The thread ends with code 0 and serves again after a new start
const leave = async (port, running) => {
  await call(port, 'thread/leave');
  const text = /Worker \d ended with code 0 and is started again/;
  const isLogged = () => text.test(app.plain(running.state.output));
  assert.ok(await app.until(isLogged, 3000), running.state.output);
  const isBack = () => isServed(port);
  assert.ok(await app.until(isBack, 8000), running.state.output);
};

test('restart app - the first application thread keeps logging', async () => {
  const edge = await app.reservePort();
  const port = await app.reservePort();
  const web = app.httpGroup(edge, { redirect: 'https' }).api;
  const server = { web, ...app.httpGroup(port) };
  const toStdout = app.LOG.toStdout.concat(['log', 'debug']);
  const dir = await app.writeApp({
    'config/server.js': toSection(server),
    'config/log.js': toSection({ ...app.LOG, toStdout }),
    'static/test.txt': 'first',
    ...BOOT,
    ...LEAVE,
  });
  const prepare = () => {
    writeCert(path.join(dir, 'cert', 'default'), ['localhost']);
  };
  await app.useApp(
    dir,
    async (running) => {
      await leave(port, running);
      const { state } = running;
      const certificates = state.output.match(/Load certificate for:/g);
      assert.strictEqual(certificates?.length, 2, state.output);
      const file = path.join(dir, 'static', 'test.txt');
      const logged = (label) => () => {
        const relative = path.join('static', 'test.txt');
        return state.output.includes(`${label}: /${relative}`);
      };
      await fsp.writeFile(file, 'second');
      assert.ok(await app.until(logged('Reload'), 5000), state.output);
      await fsp.unlink(file);
      assert.ok(await app.until(logged('Deleted'), 5000), state.output);
    },
    { prepare },
  );
});

test('restart app - a thread that ends with code 0 is replaced', async () => {
  const { dir, first, second } = await writeTwoThreads({});
  const run = async (running) => {
    const isReady = (count) => async () =>
      (await readLines(dir, 'ready.txt')).length === count;
    assert.ok(await app.until(isReady(2), 3000), running.state.output);
    await leave(first, running);
    // The new thread still learns that the application runs
    assert.ok(await app.until(isReady(3), 3000), running.state.output);
    assert.ok(await isServed(second));
  };
  await app.useApp(dir, run, { limitMs: LIMIT_MS });
});

const LEFT = 'restart app - a replaced thread fails no later start';
test(LEFT, async () => {
  const lifecycle = { start: 4000, stop: 1000, watch: 100, test: 10000 };
  const { dir, first, second } = await writeTwoThreads({
    '.applications': '.\nother\n',
    'config/lifecycle.js': toSection(lifecycle),
    'other/lib/boot/start.js': `async () => {
      const file = node.path.join(process.cwd(), 'go.txt');
      while (!node.fs.existsSync(file)) await metarhia.metautil.delay(20);
    };`,
  });
  let running = null;
  try {
    await app.addPoolApp(dir, 'other');
    running = app.spawnApp(dir);
    const { state } = running;
    // Only the first application can have started
    const hasStarted = () => state.output.includes('App started');
    assert.ok(await app.until(hasStarted, 3000, 20), state.output);
    await leave(first, running);
    await fsp.writeFile(path.join(dir, 'go.txt'), '');
    // The start timeout passes while every application has started
    const hasEnded = () => state.exit !== null;
    const ended = await app.until(hasEnded, lifecycle.start + 500);
    const output = app.plain(state.output);
    assert.strictEqual(ended, null, output);
    assert.doesNotMatch(output, /Initialization timeout/);
    assert.ok(await isServed(second), output);
  } finally {
    if (running) await app.stopApp(running);
    await removeDir(dir);
  }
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
    await removeDir(dir);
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
  await withApp(
    graceful,
    async ({ dir, port, running }) => {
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
    },
    POOL,
  );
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
  const patient = { ...POOL, wait: 5000 };
  await withApp(
    JOBS,
    async ({ dir, port }) => {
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
    },
    patient,
  );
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
  const check = async ({ dir, running }) => {
    const isDone = async () => (await readLines(dir, 'tasks.txt')).length;
    const done = await app.until(isDone, 5000);
    const output = app.plain(running.state.output);
    assert.ok(done, output);
    assert.doesNotMatch(output, /No application/);
    const files = await fsp.readdir(path.join(dir, 'tasks'));
    assert.deepStrictEqual(files, []);
  };
  await withApp(TASKS, check, POOL, writeDueTask);
});

test('restart app - no task runs while the server stops', async () => {
  const workers = { ...POOL, wait: 200 };
  const check = async ({ dir, port, running }) => {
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
  };
  await withApp(TASKS, check, workers);
});
