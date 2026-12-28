'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');

const { createContext } = require('metavm');
const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { createHost, quiet } = require('./helpers/host.js');
const { Code } = require('../lib/code.js');

const application = createHost({ console });

test('lib/code - should load code correctly', async () => {
  const code = new Code('lib', application);
  assert.strictEqual(code.name, 'lib');
  assert.strictEqual(typeof code.path, 'string');
  assert.strictEqual(typeof code.application, 'object');
  assert.deepStrictEqual(code.tree, {});

  await code.load();
  const expected = ['example', 'utils'];
  assert.deepStrictEqual(Object.keys(code.tree), expected);
  assert.strictEqual(code.tree.example.parent, code.tree);
  assert.strictEqual(typeof code.tree.example.add, 'object');
  assert.strictEqual(typeof code.tree.example.doSomething, 'function');
  assert.strictEqual(typeof code.tree.example.stop, 'function');
  assert.strictEqual(typeof code.tree.example.start, 'function');
  assert.strictEqual(code.tree.utils.UNITS.length, 9);
});

const writeLib = async (files) => {
  const dir = await makeDir();
  await writeFiles(path.join(dir, 'lib'), files);
  return dir;
};

// execute of the application, failing for the hooks that throw
const createRunner = (dir) => {
  const executed = [];
  const execute = async (fn, receiver) => {
    executed.push(fn);
    await fn.call(receiver);
  };
  const config = { lifecycle: { watch: 10 } };
  const fields = { console: quiet, config, execute };
  const host = createHost({ path: dir, sandbox: createContext({}), ...fields });
  return { host, executed };
};

test('lib/code - a removed module runs its stop hook once', async (t) => {
  const dir = await writeLib({
    'folder/stop.js': 'async () => {}',
    'folder/work.js': '({ run: async () => 1 })',
    'single.js': '({ stop: async () => {} })',
    'kept/stop.js': 'async () => {}',
    'back.js': '({ stop: async () => {} })',
  });
  try {
    const { host, executed } = createRunner(dir);
    const code = new Code('lib', host);
    await code.load();
    const { folder, single, kept, back } = code.tree;
    const hooks = [folder.stop, single.stop];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // The watcher may report the files and their directory in any order
    code.delete(path.join(code.path, 'folder', 'stop.js'));
    code.delete(path.join(code.path, 'folder'));
    code.delete(path.join(code.path, 'single.js'));
    code.delete(path.join(code.path, 'single.js'));
    // A hook removed from a module that stays is not a stop
    code.delete(path.join(code.path, 'kept', 'stop.js'));
    // A module that comes back within the watch timeout is not stopped
    code.delete(path.join(code.path, 'back.js'));
    code.set('back.js', back);
    t.mock.timers.tick(10);
    assert.deepStrictEqual(executed, hooks);
    assert.strictEqual(code.tree.folder, undefined);
    assert.notStrictEqual(code.tree.kept, undefined);
    assert.strictEqual(kept.stop, undefined);
  } finally {
    await removeDir(dir);
  }
});

test('lib/code - shutdown waits for a removal in progress', async (t) => {
  const { host, executed } = createRunner('.');
  const code = new Code('lib', host);
  const gate = Promise.withResolvers();
  const stop = () => gate.promise;
  const other = () => {};
  code.set('slow.js', { stop });
  code.set('other.js', { stop: other });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  code.delete(path.join(code.path, 'slow.js'));
  t.mock.timers.tick(host.config.lifecycle.watch);
  assert.deepStrictEqual(executed, [stop]);

  const closing = code.stop();
  const first = await Promise.race([closing, setImmediate('pending')]);
  assert.deepStrictEqual(executed, [stop, other]);
  gate.resolve();
  await closing;
  assert.strictEqual(first, 'pending');
  assert.deepStrictEqual(executed, [stop, other]);
});

test('lib/code - a second read replaces a pending start and stop', async () => {
  const { host, executed } = createRunner('.');
  const code = new Code('lib', host);
  const calls = [];
  const moduleOf = () => ({
    async start() {
      calls.push(this);
    },
    stop() {
      calls.push(this);
    },
  });
  const file = path.join('a', 'file.js');
  const boot = path.join('b', 'start.js');
  const current = moduleOf();
  code.set(file, moduleOf());
  code.set(boot, async () => calls.push('old'));
  code.set(file, current);
  code.set(boot, async () => calls.push('boot'));
  code.set('gone.js', moduleOf());
  code.set('gone.js', {});
  code.set(path.join('removed', 'file.js'), moduleOf());
  code.delete(path.join(code.path, 'removed'));
  for (const hook of code.takeStarts()) await hook();
  code.set(file, moduleOf());
  assert.deepStrictEqual(code.takeStarts(), []);
  await code.stop();
  assert.deepStrictEqual(executed, [current.stop]);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[0], current);
  assert.strictEqual(calls[1], 'boot');
  assert.strictEqual(calls[2], current);
});

test('lib/code - nested files and folders stop once at shutdown', async () => {
  const dir = await writeLib({
    'a/b/file.js': `({
      async start() { this.active = true; },
      stop() { this.active = false; },
      nested: { stop() { throw new Error('data'); } },
    })`,
    'a/c/start.js': 'async () => {}',
    'a/c/stop.js': 'async () => {}',
  });
  try {
    const { host, executed } = createRunner(dir);
    const code = new Code('lib', host);
    await code.load();
    const { b, c } = code.tree.a;
    const starts = code.takeStarts();
    assert.strictEqual(starts.length, 2);
    await Promise.all(starts.map((start) => start()));
    assert.strictEqual(b.file.active, true);
    const original = b.file;
    code.set(path.join('a', 'b', 'file.js'), { async start() {}, stop() {} });
    assert.deepStrictEqual(code.takeStarts(), []);
    await code.stop();
    await code.stop();
    assert.strictEqual(original.active, false);
    assert.deepStrictEqual(executed, [original.stop, c.stop]);
  } finally {
    await removeDir(dir);
  }
});

test('lib/code - removing a subtree and reloading a file', async (t) => {
  const dir = await writeLib({
    'a/b/item.js': '({ stop() {} })',
    'a/b/c/stop.js': 'async () => {}',
    'a/other.js': '({ stop() {} })',
  });
  try {
    const { host, executed } = createRunner(dir);
    const code = new Code('lib', host);
    await code.load();
    const { b } = code.tree.a;
    const replacement = { stop() {} };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    code.delete(path.join(code.path, 'a', 'other.js'));
    code.set(path.join('a', 'other.js'), replacement);
    code.delete(path.join(code.path, 'a', 'b'));
    code.delete(path.join(code.path, 'a', 'b', 'item.js'));
    t.mock.timers.tick(10);
    assert.deepStrictEqual(executed, [b.c.stop, b.item.stop]);
    code.delete(path.join(code.path, 'a', 'other.js'));
    await code.stop();
    t.mock.timers.tick(10);
    assert.deepStrictEqual(executed, [b.c.stop, b.item.stop, replacement.stop]);
  } finally {
    await removeDir(dir);
  }
});

test('lib/code - bus methods never become lifecycle hooks', async () => {
  const { host, executed } = createRunner('.');
  const bus = new Code('bus', host);
  bus.set(path.join('api', 'start.js'), async () => {});
  bus.set(path.join('api', 'stop.js'), async () => {});
  await bus.stop();
  assert.deepStrictEqual(bus.takeStarts(), []);
  assert.deepStrictEqual(executed, []);
});

test('lib/code - a failed stop hook does not skip the others', async () => {
  const dir = await writeLib({
    'a.js': `({ stop: async () => { throw new Error('a failed'); } })`,
    'b.js': '({ stop: async () => {} })',
    'c/stop.js': 'async () => {}',
  });
  try {
    const { host, executed } = createRunner(dir);
    const code = new Code('lib', host);
    await code.load();
    await code.stop();
    const { a, b, c } = code.tree;
    assert.deepStrictEqual(executed, [a.stop, b.stop, c.stop]);
  } finally {
    await removeDir(dir);
  }
});
