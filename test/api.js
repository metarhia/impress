'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const metavm = require('metavm');
const { createHost } = require('./helpers/host.js');
const { Api } = require('../lib/api.js');

const application = createHost({
  sandbox: metavm.createContext({ api: {} }),
  config: { network: { timeouts: {} } },
});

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
