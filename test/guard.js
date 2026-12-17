'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { Error } = require('metautil');
const { metarhia } = require('../lib/deps.js');
const {
  application,
  prepare,
  callProc,
  callMethod,
  waitFor,
} = require('./helpers/services.js');

const DENIED = 'Account is blocked';

const setup = (guard = null, request = 1000) => {
  prepare(undefined, request);
  application.api.collection = Object.create(null);
  application.api.signatures = Object.create(null);
  application.createSandbox();
  if (guard) application.setGuard(guard);
};

// The guard remembers what it was asked and answers with answer()
const createGuard = (answer = () => null) => {
  const seen = [];
  const guard = (context, target, args) => {
    seen.push({ context, target, args });
    return answer();
  };
  return { seen, guard };
};

const createGate = () => {
  const gate = Promise.withResolvers();
  return { wait: () => gate.promise, open: () => gate.resolve(null) };
};

// Loads a file of the api place from a script instead of the disk
const loadFile = async (relative, exports) => {
  const { api } = application;
  api.createScript = async () => exports;
  try {
    await api.change(path.join(api.path, relative));
  } finally {
    delete api.createScript;
  }
};

const registerCounted = () => {
  const counter = { runs: 0 };
  const run = async () => ++counter.runs;
  application.register('svc', { run });
  return counter;
};

test('guard - without a guard the call does not pass it', async () => {
  setup();
  const counter = registerCounted();
  const proc = application.getMethod('svc', '*', 'run');
  proc.guarded = () => assert.fail('a call passed a missing guard');
  assert.strictEqual(await callProc(proc), 1);
  assert.strictEqual(counter.runs, 1);
});

test('guard - null and undefined let the call run', async () => {
  const answers = [null, undefined];
  for (const answer of answers) {
    for (const isAsync of [false, true]) {
      setup(isAsync ? async () => answer : () => answer);
      const counter = registerCounted();
      assert.strictEqual(await callMethod('svc', 'run', {}, {}), 1);
      assert.strictEqual(counter.runs, 1);
    }
  }
});

test('guard - a returned error is the answer of the call', async () => {
  for (const isAsync of [false, true]) {
    const denial = new Error(DENIED, { code: 403 });
    setup(isAsync ? async () => denial : () => denial);
    const counter = registerCounted();
    const answer = await callMethod('svc', 'run', {}, {});
    assert.strictEqual(answer, denial);
    assert.strictEqual(answer.code, 403);
    assert.strictEqual(counter.runs, 0);
  }
});

test('guard - a thrown error and any other value fail the call', async () => {
  const thrown = new Error('Storage is down');
  const throwing = () => {
    throw thrown;
  };
  for (const guard of [throwing, async () => throwing()]) {
    setup(guard);
    const counter = registerCounted();
    await assert.rejects(callMethod('svc', 'run', {}, {}), thrown);
    assert.strictEqual(counter.runs, 0);
  }
  const message = 'A guard returns an error or nothing';
  for (const value of [false, true, 0, 403, 'no', {}, [], { code: 403 }]) {
    setup(async () => value);
    const counter = registerCounted();
    const call = callMethod('svc', 'run', {}, {});
    await assert.rejects(call, { name: 'TypeError', message });
    assert.strictEqual(counter.runs, 0);
  }
});

test('guard - runs before the parameters and validate', async () => {
  const steps = [];
  let answer = new Error(DENIED, { code: 403 });
  const { seen, guard } = createGuard(() => {
    steps.push('guard');
    return answer;
  });
  setup(guard);
  // Without a loaded model the parameters are checked by their own schema
  const { schemas } = application;
  application.schemas = null;
  try {
    await loadFile('math/add.js', () => ({
      parameters: { a: 'number', b: 'number' },
      validate: () => void steps.push('validate'),
      method: async ({ a, b }) => {
        steps.push('method');
        return a + b;
      },
    }));
  } finally {
    application.schemas = schemas;
  }
  const proc = application.getMethod('math', '*', 'add');
  const invalid = { a: 'x' };
  const denied = await callProc(proc, {}, invalid);
  assert.strictEqual(denied.message, DENIED);
  assert.strictEqual(seen[0].args, invalid);
  assert.deepStrictEqual(steps, ['guard']);
  answer = null;
  const refused = await callProc(proc, {}, invalid);
  assert.strictEqual(refused.code, 400);
  assert.deepStrictEqual(steps, ['guard', 'guard']);
  assert.strictEqual(await callProc(proc, {}, { a: 1, b: 2 }), 3);
  assert.deepStrictEqual(steps.slice(2), ['guard', 'validate', 'method']);
});

test('guard - sees the unit and method of every kind of call', async () => {
  const { seen, guard } = createGuard();
  setup(guard);
  await loadFile('math/add.js', () => ({ method: async () => 'file' }));
  await loadFile('math.2/add.js', () => ({ method: async () => 'version' }));
  await loadFile('calc.js', () => ({ mul: async () => 'unit object' }));
  const plugins = metarhia.metautil.plugins;
  const source = `(unit) => ({ read: () => async () => unit.table })`;
  metarhia.metautil.plugins = { fixture: source };
  try {
    const unit = () => ({ plugin: 'metautil/fixture', table: 'plugin' });
    await loadFile('rows.js', unit);
  } finally {
    metarhia.metautil.plugins = plugins;
  }
  application.register('svc', { run: async () => 'service' });
  const calls = [
    ['math', '1', 'add', 'file'],
    ['math', '2', 'add', 'version'],
    ['calc', '*', 'mul', 'unit object'],
    ['rows', '*', 'read', 'plugin'],
    ['svc', '*', 'run', 'service'],
  ];
  for (const [unit, version, method, expected] of calls) {
    const proc = application.getMethod(unit, version, method);
    assert.strictEqual(await callProc(proc, {}, {}), expected);
    const { target } = seen.at(-1);
    assert.deepStrictEqual(target, { unit, method });
    assert.ok(Object.isFrozen(target));
  }
  const discovery = application.getMethod('system', '*', 'introspect');
  const units = await callProc(discovery, {}, ['svc']);
  assert.deepStrictEqual(Object.keys(units), ['svc']);
  const { target } = seen.at(-1);
  assert.deepStrictEqual(target, { unit: 'system', method: 'introspect' });
});

test('guard - a call that times out while it waits never runs', async () => {
  const gate = createGate();
  setup(gate.wait, 20);
  const counter = registerCounted();
  const call = callMethod('svc', 'run', {}, {});
  await assert.rejects(call, { code: 'ETIMEOUT' });
  gate.open();
  await waitFor(() => application.calls.active.size === 0);
  assert.strictEqual(counter.runs, 0);
});

test('guard - a call aborted while it waits never runs', async () => {
  const gate = createGate();
  setup(gate.wait);
  const counter = registerCounted();
  const controller = new AbortController();
  const call = callMethod('svc', 'run', { signal: controller.signal }, {});
  await waitFor(() => application.calls.active.size === 1);
  const reason = new Error('Canceled', { code: 'ECANCELED' });
  controller.abort(reason);
  gate.open();
  await assert.rejects(call, reason);
  assert.strictEqual(counter.runs, 0);
});

test('guard - shutdown while it waits refuses the call', async () => {
  const gate = createGate();
  setup(gate.wait);
  const counter = registerCounted();
  const call = callMethod('svc', 'run', {}, {});
  await waitFor(() => application.calls.active.size === 1);
  const closed = application.calls.close(0);
  gate.open();
  await assert.rejects(call, { code: 503 });
  await closed;
  assert.strictEqual(counter.runs, 0);
});

test('setGuard - one function per application', () => {
  setup();
  const { setGuard } = application.sandbox.application;
  for (const value of [null, undefined, {}, 'guard']) {
    const message = 'Expected a guard function';
    assert.throws(() => setGuard(value), { name: 'TypeError', message });
  }
  assert.strictEqual(application.guard, null);
  const guard = () => null;
  setGuard(guard);
  assert.strictEqual(application.guard, guard);
  const message = 'Guard is already set';
  assert.throws(() => setGuard(() => null), { message });
  assert.strictEqual(application.guard, guard);
});
