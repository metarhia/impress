'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const metavm = require('metavm');
const { Calls } = require('../lib/calls.js');
const { Api } = require('../lib/api.js');

const root = process.cwd();

const application = {
  path: path.join(root, 'test'),
  calls: new Calls(),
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
  assert.deepStrictEqual(api.signatures['example.1'].add, ['a', 'b']);
  assert.strictEqual(await add.invoke({}, { a: 2, b: 4 }), 6);
  const invalid = await add.invoke({}, { a: '2', b: 4 });
  assert.match(invalid.message, /Invalid parameters/);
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

test('deleting an API file removes its method and signature', async () => {
  const app = { ...application, sandbox: { api: {} } };
  const api = new Api('api', app);
  const file = path.join(api.path, 'math', 'add.js');
  api.createScript = async () => () => ({ method: ({ a, b }) => a + b });
  await api.change(file);
  assert.strictEqual(app.sandbox.api.math.add({ a: 1, b: 2 }), 3);
  assert.deepStrictEqual(api.signatures['math.1'].add, ['a', 'b']);
  api.delete(file);
  assert.strictEqual(api.collection.math[1].add, undefined);
  assert.strictEqual(app.sandbox.api.math.add, undefined);
  assert.strictEqual(api.signatures['math.1'].add, undefined);
});
