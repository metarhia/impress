'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { createContext } = require('metavm');
const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { createHost, quiet } = require('./helpers/host.js');
const { Code } = require('../lib/code.js');

const application = createHost({ console, starts: [] });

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
  const execute = async (fn) => {
    executed.push(fn);
    await fn();
  };
  const config = { lifecycle: { watch: 10 } };
  const fields = { console: quiet, starts: [], config, execute };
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
