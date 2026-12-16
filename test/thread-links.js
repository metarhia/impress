'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');

const app = require('./helpers/app.js');
const { readFixture, toSection } = require('./helpers/section.js');

const ROOT = path.join(__dirname, '..');
const IMPRESS = path.join(ROOT, 'impress.js');
const FIXTURE = readFixture('links/fixture.js');
const LINKS_TEST = readFixture('links/links-case.js');
const FAILING_TEST = readFixture('links/failing-case.js');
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

const runTests = async (lib) => {
  const dir = await writeApp(lib);
  try {
    const running = app.spawnApp(dir, 'test');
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
