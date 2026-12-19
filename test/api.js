'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const metavm = require('metavm');
const { createHost } = require('./helpers/host.js');
const {
  application: server,
  prepare,
  callMethod,
} = require('./helpers/services.js');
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
  assert.strictEqual(api.collection.math, undefined);
  assert.strictEqual(app.sandbox.api.math, undefined);
  assert.strictEqual(api.signatures['math.1'], undefined);
  await api.change(file);
  assert.strictEqual(api.collection.math.default, 1);
  assert.strictEqual(app.sandbox.api.math.add({ a: 2, b: 3 }), 5);

  // A plain export has no signature
  api.createScript = async () => () => ({ pi: Math.PI });
  await api.change(path.join(api.path, 'math', 'constants.js'));
  api.delete(file);
  assert.strictEqual(api.signatures['math.1'], undefined);
  assert.strictEqual(app.sandbox.api.math.constants.pi, Math.PI);
});

test('deleting a unit file or directory removes its methods', async () => {
  const app = { ...application, sandbox: { api: {} } };
  const api = new Api('api', app);
  const scripts = {
    'calc.js': () => ({ mul: ({ a, b }) => a * b, div: ({ a, b }) => a / b }),
    [path.join('math', 'add.js')]: () => ({ method: ({ a, b }) => a + b }),
    [path.join('math', 'sub.js')]: () => ({ method: ({ a, b }) => a - b }),
    [path.join('math.2', 'add.js')]: () => ({
      method: ({ a, b }) => a + b + 0,
    }),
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
  assert.strictEqual(api.collection.calc, undefined);
  assert.strictEqual(app.sandbox.api.calc, undefined);
  assert.strictEqual(api.signatures['calc.1'], undefined);

  // Version 2 still owns the internal name add
  api.delete(path.join(api.path, 'math'));
  assert.strictEqual(math[1], undefined);
  assert.strictEqual(api.signatures['math.1'], undefined);
  assert.strictEqual(app.sandbox.api.math.add, latest);
  assert.strictEqual(app.sandbox.api.math.sub, undefined);
  assert.strictEqual(math[2].add.method, latest);

  api.delete(path.join(api.path, 'math.2', 'readme.md'));
  api.delete(path.join(api.path, 'math.2'));
  assert.strictEqual(app.sandbox.api.math, undefined);
});

test('deleting the newest API version restores the previous one', async (t) => {
  prepare();
  server.createSandbox();
  const { api } = server;
  const file = (version, name) =>
    path.join(api.path, `math.${version}`, `${name}.js`);
  const script = async (file) => () => ({ method: () => file });
  t.mock.method(api, 'createScript', script);
  const add = file(10, 'add');
  const sub = file(10, 'sub');
  for (const version of [1, 2, 10]) {
    await api.change(file(version, 'add'));
    await api.change(file(version, 'sub'));
  }
  const unit = api.collection.math;
  api.delete(add);
  assert.strictEqual(unit.default, 10);
  assert.strictEqual(server.sandbox.api.math.sub(), sub);
  assert.strictEqual(server.sandbox.api.math.add, undefined);
  api.delete(sub);
  assert.strictEqual(unit.default, 2);
  assert.strictEqual(unit[10], undefined);
  assert.strictEqual(api.signatures['math.10'], undefined);
  assert.strictEqual(await callMethod('math', 'add'), file(2, 'add'));
  assert.strictEqual(
    server.introspect(['math']).math,
    api.signatures['math.2'],
  );
  const internal = server.sandbox.api.math;
  assert.strictEqual(internal.add, unit[2].add.method);
  assert.strictEqual(internal.sub, unit[2].sub.method);

  // The watcher reports the returning files one at a time
  await api.change(sub);
  assert.strictEqual(internal.add, undefined);
  await api.change(add);
  await api.change(file(1, 'add'));
  assert.strictEqual(unit.default, 10);
  assert.strictEqual(internal.add(), add);
  assert.strictEqual(internal.sub(), sub);
  assert.deepStrictEqual(Object.keys(api.signatures['math.10']), [
    'sub',
    'add',
  ]);
  api.delete(path.dirname(add));
  assert.strictEqual(unit.default, 2);
  assert.strictEqual(internal.add, unit[2].add.method);
  for (const version of [1, 2]) api.delete(path.dirname(file(version, 'add')));
  assert.deepStrictEqual(server.introspect(['math']), {});
});
