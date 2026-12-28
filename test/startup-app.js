'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');

const app = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const { removeDir } = require('./helpers/files.js');
const { call } = require('./helpers/services-harness.js');

const GUARD = `application.setGuard(() => new Error('Denied', { code: 403 }))`;

const FILES = {
  'api/svc/run.js': `({ access: 'public', method: async () => 'first' })`,
};

const writeApp = async (files) => {
  const port = await app.reservePort();
  const dir = await app.writeApp({
    'config/server.js': toSection(app.httpGroup(port)),
    ...FILES,
    ...files,
  });
  return { dir, port };
};

const answer = async (port, method) => {
  const { status, text } = await call(port, method);
  return status === 200 ? JSON.parse(text).result : status;
};

test('startup app - a signal while reading the first config', async () => {
  const dir = await app.writeApp({
    'config/server.js': `(process.emit('SIGINT'), {})`,
  });
  const { code, output } = await app.runToExit(dir, 10000);
  assert.strictEqual(code, 0, output);
  assert.match(output, /Application server stopped by SIGINT/);
  assert.doesNotMatch(output, /TypeError|graceful shutdown timeout/);
});

test('startup app - no threads to stop with a pending task', async () => {
  const task = { id: 'next', every: '1d', name: 'next', run: 'lib.next' };
  const dir = await app.writeApp({
    'tasks/next.json': JSON.stringify(task),
  });
  const running = app.spawnApp(dir);
  try {
    const logged = () => running.state.output.includes('No threads configured');
    assert.ok(await app.until(logged, 5000), running.state.output);
    app.requestStop(running.child);
    const code = await app.exited(running, 10000);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    assert.match(output, /Application server stopped by SIGTERM/);
    assert.doesNotMatch(output, /graceful shutdown timeout/);
  } finally {
    await app.stopApp(running);
    await removeDir(dir);
  }
});

const BROKEN = [
  ['a syntax error', `({ start: async () => { ${GUARD}; }, broken: })`],
  [
    'a file missing while it loads',
    `({ key: node.fs.readFileSync('/none'), start: async () => ${GUARD} })`,
  ],
  ['a start hook that is not async', `({ start() { ${GUARD}; } })`],
];

for (const [name, source] of BROKEN) {
  test(`startup app - ${name} stops the start`, async () => {
    const { dir } = await writeApp({ 'domain/guard.js': source });
    const { code, output } = await app.runToExit(dir, 20000);
    assert.strictEqual(code, 1, output);
    assert.ok(!output.includes('Listen port'), output);
    assert.ok(!output.includes('App started'), output);
  });
}

// Packages that the application has installed for itself
const PACKAGE = '{ "version": "1.0.0", "main": "index.js" }';
const METAUTIL = JSON.stringify(require.resolve('metautil'));

const OLD_METACOM = {
  'node_modules/metacom/package.json': PACKAGE,
  'node_modules/metacom/index.js': `module.exports = {
    Server: class {},
    Listener: class {},
  };`,
};

const OTHER_METAUTIL = {
  'node_modules/metautil/package.json': PACKAGE,
  'node_modules/metautil/index.js': `module.exports = {
    ...require(${METAUTIL}),
    getSignature: () => ['of the application'],
  };`,
};

const COPIES = 'have two copies of';

test('startup app - an old Metacom of the application is named', async () => {
  const { dir } = await writeApp(OLD_METACOM);
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1, output);
  assert.ok(output.includes('Metacom needs endpoint sessions'), output);
  const copy = path.join(dir, 'node_modules', 'metacom');
  assert.ok(output.includes(`${COPIES} metacom: 1.0.0 in ${copy} and`), output);
  assert.ok(!output.includes('App started'), output);
});

test('startup app - discovery reads signatures by itself', async () => {
  const { dir, port } = await writeApp({
    ...OTHER_METAUTIL,
    'api/svc/add.js': `({
      access: 'public',
      method: async ({ a, b = 2 }) => a + b,
    })`,
    'api/svc/describe.js': `({
      access: 'public',
      method: async () => ({
        signature: metarhia.metautil.getSignature(() => {}),
        units: await application.introspect(['svc']),
      }),
    })`,
  });
  await app.useApp(dir, async ({ state }) => {
    const { signature, units } = await answer(port, 'svc/describe');
    // The copy of the application is in use, but not for clients
    assert.deepStrictEqual(signature, ['of the application']);
    assert.deepStrictEqual(units.svc.add, ['a', 'b']);
    // One line for the server, not one for each thread
    const output = app.plain(state.output);
    assert.strictEqual(output.split(COPIES).length, 2, output);
    const fix = `"overrides": { "metautil": "$metautil" }`;
    assert.ok(output.includes(fix), output);
  });
});

test('startup app - a missing package is named once', async () => {
  const ports = [await app.reservePort(), await app.reservePort()];
  const host = '127.0.0.1';
  const protocols = ['http/1.1'];
  const redirect = { host, ports: [ports[0]], protocols, redirect: 'https' };
  const api = { host, ports: [ports[1]], protocols };
  const files = {
    'config/server.js': toSection({ redirect, api }),
    'config/workers.js': toSection({ ...app.WORKERS, pool: 1 }),
  };
  const pkg = { dependencies: { 'absent-package': '1.0.0' } };
  const dir = await app.writeApp(files, pkg);
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1, output);
  const named = output.split('Can not load modules:').length - 1;
  assert.strictEqual(named, 1, output);
  assert.ok(output.includes('- absent-package: Error: '), output);
});

test('startup app - one start reports every broken file', async () => {
  const { dir } = await writeApp({
    'lib/one.js': `(() => { throw new Error('First cause'); })()`,
    'lib/two.js': `(() => { throw new Error('Second cause'); })()`,
    'domain/three.js': `(() => { throw new Error('Third cause'); })()`,
    'lib/boot/start.js': `async () => console.error('Hook has run')`,
  });
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1);
  for (const cause of ['First', 'Second', 'Third']) {
    assert.ok(output.includes(`${cause} cause`), output);
  }
  assert.ok(!output.includes('Hook has run'), output);
});

for (const [name, folder] of [
  ['the first', '.'],
  ['another', 'other'],
]) {
  test(`startup app - ${name} broken configuration has one error`, async () => {
    const { dir } = await writeApp({
      '.applications': '.\nother\n',
      [`${folder}/config/log.js`]: '({ keepDays: ',
    });
    const { code, output } = await app.runToExit(dir, 20000);
    assert.strictEqual(code, 1, output);
    const config = path.join(dir, folder, 'config');
    const reason = `Can not read configuration: ${config}`;
    assert.ok(output.includes(reason), output);
    assert.ok(!output.includes('TypeError'), output);
    // Told before the shutdown of the threads that run
    const beforeStop = output.split('Graceful shutdown')[0];
    assert.ok(beforeStop.includes(reason), output);
  });
}

// The first application runs when the start of the other one fails
const RUNNING = {
  '.applications': '.\nother\n',
  'lib/storage/start.js': `async () => {
    const file = node.path.join(process.cwd(), 'ready.txt');
    application.once('ready', () => node.fs.writeFileSync(file, ''));
  };`,
  'lib/storage/stop.js': `async () => {
    await metarhia.metautil.delay(200);
    console.info('Storage is closed');
  };`,
};

const FAILURES = [
  [
    'a failed hook',
    `throw new Error('Failed', { cause: new Error('On purpose') });`,
    /Failed to execute method: Error: Failed\n[^]*Cause: Error: On purpose\n/,
  ],
  [
    'a hook that never ends',
    'await new Promise(() => {});',
    /Initialization timeout: 4000 ms are over, not started: \S+other\n/,
  ],
];

for (const [name, end, reason] of FAILURES) {
  test(`startup app - ${name} stops the threads that run`, async () => {
    const lifecycle = { start: 4000, stop: 5000, watch: 100, test: 10000 };
    const { dir } = await writeApp({
      ...RUNNING,
      'config/lifecycle.js': toSection(lifecycle),
      'other/lib/boot/start.js': `async () => {
        const file = node.path.join(process.cwd(), 'ready.txt');
        while (!node.fs.existsSync(file)) await metarhia.metautil.delay(20);
        ${end}
      };`,
    });
    await app.addPoolApp(dir, 'other');
    const { code, output } = await app.runToExit(dir, 20000);
    assert.strictEqual(code, 1, output);
    assert.ok(output.includes('Storage is closed'), output);
    assert.ok(output.includes('Can not start Application server'), output);
    assert.doesNotMatch(output, /graceful shutdown timeout|stopped by/);
    assert.match(output, reason);
    // A failed hook is logged once
    assert.ok(output.split('Error: Failed').length <= 2, output);
  });
}

test('startup app - a failed start never tells it has started', async () => {
  const { dir } = await writeApp({
    'config/workers.js': toSection({ ...app.WORKERS, pool: 2 }),
    'lib/boot/start.js': `async () => {
      await metarhia.metautil.delay(200);
      if (application.worker.id === 'W1') throw new Error('Failed');
      application.once('ready', () => console.info('Got ready'));
      await metarhia.metautil.delay(500);
    };`,
    'lib/boot/stop.js': `async () => {
      if (application.worker.id === 'W1') return;
      await metarhia.metautil.delay(1000);
    };`,
  });
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1, output);
  assert.doesNotMatch(output, /App started|Got ready/);
});

test('startup app - a broken method is absent, the rest works', async () => {
  const { dir, port } = await writeApp({
    'api/svc/broken.js': `({ access: 'public', method: async () => { } `,
    'api/svc.2/run.js': `({ access: 'public', method: } )`,
    'api/other/run.js': `({ access: 'public', method: async () => 'other' })`,
  });
  await app.useApp(dir, async (running) => {
    assert.strictEqual(await answer(port, 'other/run'), 'other');
    assert.strictEqual(await answer(port, 'svc.1/run'), 'first');
    // Version 2 is broken and does not fall back to version 1
    assert.strictEqual(await answer(port, 'svc/run'), 404);
    const file = path.join(dir, 'api', 'svc.2', 'run.js');
    const next = `({ access: 'public', method: async () => 'second' })`;
    await fsp.writeFile(file, next);
    const isFixed = async () => {
      const reply = await answer(port, 'svc/run');
      return reply === 'second';
    };
    assert.ok(await app.until(isFixed, 10000));
    // A broken change is logged and keeps the last valid method
    await fsp.writeFile(file, '({ broken: ');
    const isLogged = () => running.state.output.split('SyntaxError').length > 3;
    assert.ok(await app.until(isLogged, 10000), running.state.output);
    assert.strictEqual(await answer(port, 'svc/run'), 'second');
  });
});
