'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const metavm = require('metavm');
const { Api } = require('../lib/api.js');

const root = process.cwd();

const application = {
  path: path.join(root, 'test'),
  sandbox: metavm.createContext({ api: {} }),
  watcher: { watch() {} },
  absolute(relative) {
    return path.join(this.path, relative);
  },
  config: { network: { timeouts: {} } },
};

test('lib/api load - should load API correctly', async () => {
  const api = new Api('api', application);
  await api.load();
  const { example } = api.collection;

  assert.strictEqual(example.default, 1);
  const { add } = example['1'];
  const methodType = add.method.constructor.name;
  assert.strictEqual(add.constructor.name, 'Procedure');
  assert.strictEqual(typeof add.method, 'function');
  assert.strictEqual(methodType, 'AsyncFunction');

  const exportsKeys = ['parameters', 'method', 'returns'];
  assert.deepStrictEqual(Object.keys(add.exports), exportsKeys);
  assert.strictEqual(typeof add.script, 'function');
  assert.strictEqual(add.methodName, 'method');
  assert.strictEqual(typeof add.application, 'object');
  assert.strictEqual(add.parameters.constructor.name, 'Schema');
  assert.strictEqual(add.returns.constructor.name, 'Schema');
  assert.strictEqual(add.errors, null);
  assert.strictEqual(add.semaphore, null);
  assert.strictEqual(add.caption, '');
  assert.strictEqual(add.description, '');
  assert.strictEqual(add.access, '');
  assert.strictEqual(add.validate, null);
  assert.strictEqual(add.timeout, 0);
  assert.strictEqual(add.serializer, null);
  assert.strictEqual(add.protocols, null);
  assert.strictEqual(add.deprecated, false);
  assert.strictEqual(add.assert, null);
  assert.strictEqual(add.examples, null);
});

test('lib/api load - protect comes from the config list', async () => {
  const list = ['example/add', 'other'];
  const config = { network: { timeouts: {} }, protection: { protect: list } };
  const listed = new Api('api', { ...application, config });
  await listed.load();
  assert.strictEqual(listed.collection.example['1'].add.protect, true);
  const plain = new Api('api', application);
  await plain.load();
  assert.strictEqual(plain.collection.example['1'].add.protect, false);
  const unit = { ...config, protection: { protect: ['example'] } };
  const whole = new Api('api', { ...application, config: unit });
  await whole.load();
  assert.strictEqual(whole.collection.example['1'].add.protect, true);
});
