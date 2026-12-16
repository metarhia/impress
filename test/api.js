'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const metavm = require('metavm');
const { createHost } = require('./helpers/host.js');
const { Api } = require('../lib/api.js');

const application = createHost({
  sandbox: metavm.createContext({ api: {} }),
  config: { network: { timeouts: {} } },
});
const server = { ...application };

test('lib/api load - should load API correctly', async () => {
  const api = new Api('api', application);
  await api.load();
  const { example } = api.collection;

  assert.strictEqual(example.default, 1);
  const { add } = example['1'];
  assert.deepStrictEqual(api.signatures('example', '1').add, ['a', 'b']);
  assert.strictEqual(await add.invoke({}, { a: 2, b: 4 }), 6);
  const invalid = await add.invoke({}, { a: '2', b: 4 });
  assert.match(invalid.message, /Invalid parameters/);
});

test('deleting an API file removes its method and signature', async () => {
  const app = { ...application, sandbox: { api: {} } };
  const api = new Api('api', app);
  const file = path.join(api.path, 'math', 'add.js');
  api.createScript = async () => () => ({ method: ({ a, b }) => a + b });
  await api.change(file);
  assert.strictEqual(app.sandbox.api.math.add({ a: 1, b: 2 }), 3);
  assert.deepStrictEqual(api.signatures('math', '1').add, ['a', 'b']);
  api.delete(file);
  assert.strictEqual(api.collection.math, undefined);
  assert.strictEqual(app.sandbox.api.math, undefined);
  assert.deepStrictEqual(api.signatures('math', '1'), {});
  await api.change(file);
  assert.strictEqual(api.collection.math.default, 1);
  assert.strictEqual(app.sandbox.api.math.add({ a: 2, b: 3 }), 5);

  // A plain export has no signature
  api.createScript = async () => () => ({ pi: Math.PI });
  await api.change(path.join(api.path, 'math', 'constants.js'));
  api.delete(file);
  assert.deepStrictEqual(api.signatures('math', '1'), {});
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
  const methodsOf = (name, version) =>
    Object.keys(api.signatures(name, version));
  assert.deepStrictEqual(methodsOf('calc', '1'), ['mul', 'div']);
  assert.deepStrictEqual(methodsOf('math', '1'), ['add', 'sub']);
  const latest = app.sandbox.api.math.add;
  assert.strictEqual(latest, api.getMethod('math', '2', 'add').method);

  api.delete(path.join(api.path, 'calc.js'));
  assert.strictEqual(api.collection.calc, undefined);
  assert.strictEqual(app.sandbox.api.calc, undefined);
  assert.deepStrictEqual(api.signatures('calc', '1'), {});

  // Version 2 still owns the internal name add
  api.delete(path.join(api.path, 'math'));
  assert.strictEqual(api.getMethod('math', '1', 'add'), null);
  assert.deepStrictEqual(api.signatures('math', '1'), {});
  assert.strictEqual(app.sandbox.api.math.add, latest);
  assert.strictEqual(app.sandbox.api.math.sub, undefined);
  assert.strictEqual(api.getMethod('math', '*', 'add').method, latest);

  api.delete(path.join(api.path, 'math.2', 'readme.md'));
  api.delete(path.join(api.path, 'math.2'));
  assert.strictEqual(app.sandbox.api.math, undefined);
});

// Scripts by the path of their file. An error is thrown instead of a script.
const createApi = (t, scripts) => {
  server.sandbox = { api: {} };
  const api = new Api('api', server);
  t.mock.method(api, 'createScript', async (filePath) => {
    const exports = await scripts[api.relative(filePath)];
    if (exports instanceof Error) throw exports;
    return () => exports;
  });
  const change = (name) => api.change(path.join(api.path, name));
  const remove = (name) => api.delete(path.join(api.path, name));
  const names = (name, version = '*') =>
    Object.keys(api.signatures(name, version)).toSorted();
  return { api, change, remove, names };
};

test('a reloaded unit file loses the methods it has no more', async (t) => {
  const method = async () => 1;
  const scripts = {
    'math.js': { access: 'public', add: method, sub: method },
    [path.join('math', 'mul.js')]: { method },
  };
  const { api, change, names } = createApi(t, scripts);
  for (const name of Object.keys(scripts)) await change(name);
  server.sandbox.api.math.provider = 'own field';
  assert.deepStrictEqual(names('math'), ['add', 'mul', 'sub']);
  scripts['math.js'] = { add: method };
  await change('math.js');
  assert.deepStrictEqual(names('math'), ['add', 'mul']);
  assert.strictEqual(api.getMethod('math', '1', 'sub'), null);
  const { math } = server.sandbox.api;
  assert.deepStrictEqual(Object.keys(math).toSorted(), [
    'add',
    'mul',
    'provider',
  ]);
});

test('a method of two files is back when one of them goes', async (t) => {
  const scripts = {
    'math.js': { add: async () => 'unit' },
    [path.join('math', 'add.js')]: { method: async () => 'file' },
  };
  const { api, change, remove } = createApi(t, scripts);
  for (const name of Object.keys(scripts)) await change(name);
  const add = () => api.getMethod('math', '*', 'add').invoke({});
  assert.strictEqual(await add(), 'file');
  remove('math');
  assert.strictEqual(await add(), 'unit');
});

test('a broken replacement keeps the last valid methods', async (t) => {
  const scripts = { 'math.js': { add: async () => 1 } };
  const { api, change } = createApi(t, scripts);
  await change('math.js');
  const before = api.getMethod('math', '*', 'add');
  const broken = [new SyntaxError('Broken'), { plugin: 'metautil/unknown' }];
  for (const exports of broken) {
    scripts['math.js'] = exports;
    await assert.rejects(change('math.js'));
    assert.strictEqual(api.getMethod('math', '*', 'add'), before);
  }
});

test('a broken new version does not fall back to the old one', async (t) => {
  const method = async () => 1;
  const scripts = {
    [path.join('math', 'add.js')]: { access: 'public', method },
    [path.join('math.2', 'add.js')]: new SyntaxError('Broken'),
  };
  const { api, change, remove } = createApi(t, scripts);
  const [first, second] = Object.keys(scripts);
  await change(first);
  await assert.rejects(change(second), /Broken/);
  assert.strictEqual(api.getMethod('math', '*', 'add'), null);
  assert.notStrictEqual(api.getMethod('math', '1', 'add'), null);
  remove(second);
  assert.notStrictEqual(api.getMethod('math', '*', 'add'), null);
});

test('only the last read of an API file counts', async (t) => {
  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  const scripts = { 'math.js': reads[0].promise };
  const { api, change, remove, names } = createApi(t, scripts);
  const old = change('math.js');
  scripts['math.js'] = reads[1].promise;
  const last = change('math.js');
  reads[1].resolve({ last: async () => 2 });
  await last;
  reads[0].resolve({ old: async () => 1 });
  await old;
  assert.deepStrictEqual(names('math'), ['last']);

  const late = Promise.withResolvers();
  scripts['math.js'] = late.promise;
  const pending = change('math.js');
  remove('math.js');
  late.resolve({ stale: async () => 3 });
  await pending;
  assert.strictEqual(api.getMethods('math', '*'), null);
});
