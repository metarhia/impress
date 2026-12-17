'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const metavm = require('metavm');
const { createHost } = require('./helpers/host.js');
const { Calls } = require('../lib/calls.js');
const { Api } = require('../lib/api.js');

const application = createHost({
  calls: new Calls(),
  services: { clientLimit: () => null },
  sandbox: metavm.createContext({ api: {} }),
  config: {},
  timeouts: {},
});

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
  const config = { protection: { protect: list } };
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

test('deleting a unit file or directory removes its methods', async () => {
  const app = { ...application, sandbox: { api: {} } };
  const api = new Api('api', app);
  const scripts = {
    'calc.js': () => ({ mul: ({ a, b }) => a * b, div: ({ a, b }) => a / b }),
    'math/add.js': () => ({ method: ({ a, b }) => a + b }),
    'math/sub.js': () => ({ method: ({ a, b }) => a - b }),
    'math.2/add.js': () => ({ method: ({ a, b }) => a + b + 0 }),
  };
  api.createScript = async (file) => scripts[api.relative(file)];
  for (const name of Object.keys(scripts)) {
    await api.change(path.join(api.path, name));
  }
  const { calc, math } = api.collection;
  assert.deepStrictEqual(Object.keys(calc[1]), ['mul', 'div']);
  assert.deepStrictEqual(Object.keys(math[1]), ['add', 'sub']);
  const latest = app.sandbox.api.math.add;
  assert.strictEqual(latest, math[2].add.method);

  api.delete(path.join(api.path, 'calc.js'));
  assert.deepStrictEqual(Object.keys(calc[1]), []);
  assert.deepStrictEqual(Object.keys(app.sandbox.api.calc), []);
  assert.deepStrictEqual(Object.keys(api.signatures['calc.1']), []);

  // Version 2 still owns the internal name add
  api.delete(path.join(api.path, 'math'));
  assert.deepStrictEqual(Object.keys(math[1]), []);
  assert.strictEqual(app.sandbox.api.math.add, latest);
  assert.strictEqual(app.sandbox.api.math.sub, undefined);
  assert.strictEqual(math[2].add.method, latest);

  api.delete(path.join(api.path, 'math.2', 'readme.md'));
  api.delete(path.join(api.path, 'math.2'));
  assert.strictEqual(app.sandbox.api.math.add, undefined);
});
