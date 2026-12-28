'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { test } = require('node:test');
const assert = require('node:assert');

const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const deps = require('../lib/deps.js');
const { node, npm, metarhia } = deps;

test('lib/deps - should have correct dependencies structure', async () => {
  const expectedNamespaces = ['node', 'npm', 'metarhia', 'notLoaded', 'wt'];
  assert.deepStrictEqual(Object.keys(deps), expectedNamespaces);
  assert.strictEqual(typeof node, 'object');
  assert.strictEqual(typeof node.os, 'object');
  assert.strictEqual(typeof node.test, 'function');
  assert.strictEqual(node.workerThreads, require('node:worker_threads'));
  assert.strictEqual(node.workerThreads, node.worker_threads);
  assert.strictEqual(node.childProcess, node.child_process);
  assert.strictEqual(node.asyncHooks, node.async_hooks);
  assert.strictEqual(node.perfHooks, node.perf_hooks);
  assert.strictEqual(node.stringDecoder, node.StringDecoder);
  assert.strictEqual(node['node:test'], undefined);
  assert.strictEqual(typeof npm, 'object');
  assert.strictEqual(npm.ws, undefined);
  assert.strictEqual(typeof metarhia, 'object');
  assert.strictEqual(typeof metarhia.metaschema, 'object');
  assert.strictEqual(deps.notLoaded instanceof Set, true);
});

// A thread with the application and one that only redirects, as the main
// thread describes them
const THREADS = [
  [{ kind: 'server', thread: { application: true } }, 'ready'],
  [{ kind: 'worker', thread: null }, 'ready'],
  [{ kind: 'server', thread: { application: false } }, 'none'],
  [{ kind: 'balancer', thread: { application: false } }, 'none'],
];

const readPackages = (dir, workerData) =>
  new Promise((resolve, reject) => {
    const file = JSON.stringify(path.join(__dirname, '../lib/deps.js'));
    const code = `
      const { parentPort } = require('node:worker_threads');
      process.cwd = () => ${JSON.stringify(dir)};
      const { npm, metarhia } = require(${file});
      const metacom = typeof metarhia.metacom.Server;
      parentPort.postMessage([npm.smallPackage?.state ?? 'none', metacom]);
    `;
    const worker = new Worker(code, { eval: true, workerData });
    worker.once('message', resolve);
    worker.once('error', reject);
  });

test('lib/deps - packages load only beside the application', async () => {
  const dir = await makeDir();
  try {
    await writeFiles(dir, {
      'package.json': '{ "dependencies": { "small-package": "1.0.0" } }',
      'node_modules/small-package/package.json': '{ "main": "index.js" }',
      'node_modules/small-package/index.js': `exports.state = 'ready';`,
    });
    for (const [workerData, expected] of THREADS) {
      const loaded = await readPackages(dir, workerData);
      assert.deepStrictEqual(loaded, [expected, 'function']);
    }
  } finally {
    await removeDir(dir);
  }
});

test('lib/deps - impress packages load when the app has none', async () => {
  const dir = await makeDir();
  try {
    await fsp.writeFile(path.join(dir, 'package.json'), '{"name":"app"}');
    const depsPath = path.join(__dirname, '../lib/deps.js');
    const script = [
      `const deps = require(${JSON.stringify(depsPath)});`,
      'const { notLoaded, metarhia } = deps;',
      'const loaded = { notLoaded: notLoaded.size };',
      'loaded.metacom = typeof metarhia.metacom.Server;',
      'loaded.metavm = typeof metarhia.metavm.createContext;',
      'console.log(JSON.stringify(loaded));',
    ].join('\n');
    const options = { cwd: dir, encoding: 'utf8' };
    const output = execFileSync(process.execPath, ['-e', script], options);
    const loaded = JSON.parse(output);
    assert.deepStrictEqual(loaded, {
      notLoaded: 0,
      metacom: 'function',
      metavm: 'function',
    });
  } finally {
    await removeDir(dir);
  }
});
