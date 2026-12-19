'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');

const { delay } = require('metautil');

const app = require('./helpers/app.js');
const { readFixture, toSection } = require('./helpers/section.js');

const ROOT = path.join(__dirname, '..');
const IMPRESS = path.join(ROOT, 'impress.js');
const FIXTURE = readFixture('links/fixture.js');
const LINKS_TEST = readFixture('links/links-case.js');
const FAILING_TEST = readFixture('links/failing-case.js');
const NESTED_TEST = readFixture('links/nested-case.js');
const LATE_TEST = readFixture('links/late-case.js');
const CONSOLE_TEST = readFixture('links/console-case.js');
const HANG_TEST = readFixture('links/hang-case.js');
const SLOW_REPORTER = path.join(__dirname, 'fixtures/links/slow-reporter.js');
const RUN_LIMIT_MS = 60000;

const LOG = { ...app.LOG, toStdout: [...app.LOG.toStdout, 'debug'] };

const writeApp = async (lib) => {
  const port = await app.reservePort();
  const api = { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] };
  return app.writeApp({
    'config/log.js': toSection(LOG),
    'config/workers.js': toSection({ ...app.WORKERS, pool: 2 }),
    'config/server.js': toSection({ api }),
    'lib/fixture.js': FIXTURE,
    ...lib,
  });
};

const countOf = (text, part) => text.split(part).length - 1;

const runTests = async (lib, flags) => {
  const dir = await writeApp(lib);
  try {
    const running = app.spawnApp(dir, 'test', flags);
    const code = await app.exited(running, RUN_LIMIT_MS);
    return { code, output: app.plain(running.state.output) };
  } finally {
    await app.removeApp(dir);
  }
};

test('thread links - invoke, errors, types, pool, scheduler', async () => {
  const { code, output } = await runTests({ 'lib/links.test.js': LINKS_TEST });
  assert.ok(output.includes('Passed 1, Failed: 0'), output);
  assert.strictEqual(code, 0, output);
});

test('thread links - failed app tests exit with code 1', async () => {
  const lib = { 'lib/failing.test.js': FAILING_TEST };
  const { code, output } = await runTests(lib);
  assert.ok(output.includes('Passed 0, Failed: 1'), output);
  assert.strictEqual(code, 1, output);
});

// A subtest that replaces the console must not hide an earlier report
test('thread links - every failed subtest is reported', async () => {
  const lib = { 'lib/nested.test.js': NESTED_TEST };
  const { code, output } = await runTests(lib);
  assert.strictEqual(code, 1, output);
  assert.ok(output.includes('Passed 1, Failed: 4'), output);
  const file = path.join(path.sep, 'lib', 'nested.test.js');
  const expected = [
    'Failed: nested > first > deep (',
    'TypeError: Cannot read properties of undefined',
    `(${file}:7:22)`,
    'Failed: nested > first (',
    '1 subtest failed',
    'Failed: nested > with a cause (',
    'Error: Outer reason',
    'cause: RangeError: Inner reason',
    'Failed: nested (',
    '2 subtests failed',
  ];
  for (const text of expected) assert.ok(output.includes(text), output);
});

test('thread links - an app without tests ends at once with 0', async () => {
  const { code, output } = await runTests({});
  assert.strictEqual(code, 0, output);
  assert.ok(output.includes('Passed 0, Failed: 0'), output);
});

// The events of a run wait for the slowest reporter
test('thread links - a failure reported late ends with 1', async () => {
  const flags = [
    `--test-reporter=${pathToFileURL(SLOW_REPORTER)}`,
    '--test-reporter-destination=stdout',
    '--test-reporter-destination=stdout',
  ];
  const lib = { 'lib/late.test.js': LATE_TEST };
  const { code, output } = await runTests(lib, flags);
  assert.strictEqual(code, 1, output);
  assert.ok(output.includes('Failed: reported late ('), output);
  assert.ok(output.includes('Passed 20, Failed: 1'), output);
});

test('thread links - a console never given back hides nothing', async () => {
  const failed = await runTests({ 'lib/console.test.js': CONSOLE_TEST });
  assert.strictEqual(failed.code, 1, failed.output);
  assert.ok(failed.output.includes('Failed: keeps the console ('));
  assert.ok(failed.output.includes('Passed 0, Failed: 1'), failed.output);
  const lifecycle = { start: 30000, stop: 5000, watch: 1000, test: 1000 };
  const lib = {
    'lib/hang.test.js': HANG_TEST,
    'config/lifecycle.js': toSection(lifecycle),
  };
  const hung = await runTests(lib);
  assert.strictEqual(hung.code, 1, hung.output);
  assert.ok(hung.output.includes('Test execution timed out'), hung.output);
});

test('thread links - SIGTERM stops every thread over its link', async () => {
  const dir = await writeApp();
  try {
    const running = app.spawnApp(dir);
    await app.started(running, RUN_LIMIT_MS);
    app.requestStop(running.child);
    const code = await app.exited(running, RUN_LIMIT_MS);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 0, output);
    const started = countOf(output, 'Application started in worker');
    const stopped = countOf(output, 'Graceful shutdown in worker ');
    assert.strictEqual(started, 3, output);
    assert.strictEqual(stopped, started + 1, output);
  } finally {
    await app.removeApp(dir);
  }
});

test('a closed supervisor output pipe permits graceful shutdown', async () => {
  const config = { ...LOG, toFile: ['error'] };
  const dir = await writeApp({ 'config/log.js': toSection(config) });
  try {
    const running = app.spawnApp(dir);
    const { child, state } = running;
    await app.started(running, RUN_LIMIT_MS);
    child.stdout.destroy();
    app.requestStop(child);
    const code = await app.exited(running, RUN_LIMIT_MS);
    assert.strictEqual(code, 0, state.output);
    const logs = path.join(dir, 'log');
    for (const file of await fsp.readdir(logs)) {
      const log = await fsp.readFile(path.join(logs, file), 'utf8');
      assert.doesNotMatch(log, /Uncaught exception:.*EPIPE/);
    }
  } finally {
    await app.removeApp(dir);
  }
});

// More than the pipe holds, written by a thread while it stops
const LAST_WORDS = {
  'lib/words/stop.js': `async () => {
    console.info('.'.repeat(1 << 20));
    console.info('Last words of the thread');
  };`,
};

test('thread links - the last lines reach a slow reader', async () => {
  const dir = await writeApp(LAST_WORDS);
  try {
    const running = app.spawnApp(dir);
    await app.started(running, RUN_LIMIT_MS);
    running.child.stdout.pause();
    app.requestStop(running.child);
    await delay(1500);
    running.child.stdout.resume();
    const code = await app.exited(running, RUN_LIMIT_MS);
    const output = app.plain(running.state.output);
    const tail = output.slice(-1000);
    assert.strictEqual(code, 0, tail);
    assert.ok(output.includes('Last words of the thread'), tail);
    assert.ok(output.includes('stopped by SIGTERM'), tail);
  } finally {
    await app.removeApp(dir);
  }
});

test('thread links - an unread pipe does not hold the exit', async () => {
  const lifecycle = { start: 30000, stop: 2000, watch: 1000, test: 10000 };
  const files = { ...LAST_WORDS, 'config/lifecycle.js': toSection(lifecycle) };
  const dir = await writeApp(files);
  try {
    const running = app.spawnApp(dir);
    await app.started(running, RUN_LIMIT_MS);
    running.child.stdout.pause();
    const started = Date.now();
    const exit = once(running.child, 'exit');
    app.requestStop(running.child);
    const timer = setTimeout(() => running.child.kill('SIGKILL'), 10000);
    const [code, signal] = await exit;
    clearTimeout(timer);
    const elapsed = Date.now() - started;
    running.child.stdout.resume();
    await running.state.exited;
    assert.strictEqual(signal, null);
    assert.strictEqual(code, 0);
    assert.ok(elapsed < 2000 + 1500, `${elapsed}ms`);
  } finally {
    await app.removeApp(dir);
  }
});

test('thread links - no impress messages on parentPort', async () => {
  const lib = path.join(ROOT, 'lib');
  const names = await fsp.readdir(lib);
  const files = names.map((name) => path.join(lib, name)).concat([IMPRESS]);
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file.endsWith('.js')) continue;
    const source = await fsp.readFile(file, 'utf8');
    assert.ok(!source.includes('parentPort'), file);
    const messages = countOf(source, `on('message'`);
    const marker = `message === 'shutdown'`;
    const shutdown = file === IMPRESS && source.includes(marker);
    const allowed = shutdown ? 1 : 0;
    assert.strictEqual(messages, allowed, file);
  }
});
