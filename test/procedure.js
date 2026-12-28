'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { MessageChannel } = require('node:worker_threads');

const { Context, MetacomPeer } = require('metacom');
const metautil = require('metautil');
const { Procedure, ServiceProcedure } = require('../lib/procedure.js');
const { createQueue } = require('../lib/queue.js');
const { Calls } = require('../lib/calls.js');

const DONE = 'success';
const NO_LIMITS = { timeout: 0, queues: [], clients: [] };

const createApplication = (timeouts = {}) => ({
  calls: new Calls(),
  semaphore: createQueue({ concurrency: 10, size: 0, timeout: 0 }),
  services: { clientLimits: () => [] },
  timeouts,
});

const delayed = async ({ waitTime }) => {
  await metautil.delay(waitTime);
  return DONE;
};

test('validation and domain errors use the current call context', async () => {
  const script = (context) => ({
    validate: () => {
      if (!context.allowed) throw new Error('Denied');
    },
    method: async () => new metautil.DomainError('missing'),
    errors: { missing: context.message },
  });
  const procedure = new Procedure(script, 'method', createApplication());
  await assert.rejects(procedure.invoke({ allowed: false }), /Denied/);
  for (const message of ['Initial', 'Updated']) {
    const error = await procedure.invoke({ allowed: true, message });
    assert.strictEqual(error.message, message);
    assert.strictEqual(error.code, 'missing');
  }
});

test('a call without arguments gets an empty object', async () => {
  const guarded = [];
  const guard = (context, target, args) => void guarded.push(args);
  const app = { ...createApplication(), guard };
  const script = () => ({
    parameters: { 'name?': 'string' },
    method: async ({ name = 'none' }) => name,
  });
  const service = async (args) => Object.keys(args).length;
  const file = new Procedure(script, 'method', app);
  const method = new ServiceProcedure(service, 'public', app, NO_LIMITS);
  const context = () => ({ signal: new AbortController().signal });
  for (const args of [undefined, null, {}]) {
    assert.strictEqual(await file.invoke(context(), args), 'none');
    assert.strictEqual(await method.invoke(context(), args), 0);
  }
  assert.deepStrictEqual(guarded, new Array(6).fill({}));
  const answer = await file.invoke(context(), 0);
  assert.strictEqual(answer.code, 400);
});

test('timeout during validation never starts the handler', async () => {
  const ready = Promise.withResolvers();
  const app = createApplication({ request: 10 });
  let started = false;
  const script = () => ({
    validate: () => ready.promise,
    method: async () => {
      started = true;
    },
  });
  const proc = new Procedure(script, 'method', app);
  await assert.rejects(proc.invoke({}), { code: 'ETIMEOUT' });
  ready.resolve();
  await app.calls.close(1000);
  assert.strictEqual(app.calls.size, 0);
  assert.strictEqual(started, false);
});

test('a failed async validation skips the handler', async () => {
  const calls = [];
  const script = () => ({
    validate: async ({ value }) => {
      await Promise.resolve();
      if (value < 0) throw new Error('Negative value');
    },
    method: async ({ value }) => calls.push(value),
  });
  const proc = new Procedure(script, 'method', createApplication());
  await assert.rejects(proc.invoke({}, { value: -1 }), /Negative value/);
  await proc.invoke({}, { value: 5 });
  assert.deepStrictEqual(calls, [5]);
});

test('empty schemas of a method accept a call without data', async () => {
  const nested = { options: {} };
  for (const parameters of [{}, nested]) {
    const script = () => ({ parameters, method: async () => DONE });
    const proc = new Procedure(script, 'method', createApplication());
    assert.strictEqual(await proc.invoke({}, parameters), DONE);
  }
});

test('lib/procedure - should handle timeout correctly', async () => {
  const script = () => ({
    timeout: 100,

    method: delayed,
  });

  const application = createApplication({ request: 20 });

  const procedure = new Procedure(script, 'method', application);

  await assert.rejects(
    () => procedure.invoke({}, { waitTime: 150 }),
    new Error('Timeout of 100ms reached'),
  );

  const result = await procedure.invoke({}, { waitTime: 50 });
  assert.strictEqual(result, DONE);
});

test('API queue recovers from overflow and wait timeouts', async () => {
  const app = createApplication();
  const queue = { concurrency: 1, size: 1, timeout: 20 };
  const script = () => ({ queue, method: delayed });
  const proc = new Procedure(script, 'method', app);
  const first = {};
  await proc.enter(first);
  const waiting = proc.enter({});
  await assert.rejects(proc.enter({}), /queue is full/);
  await assert.rejects(waiting, /Semaphore timeout/);
  proc.leave(first);
  const next = {};
  await proc.enter(next);
  proc.leave(next);
  assert.strictEqual(app.semaphore.counter, 10);
});

test('lib/procedure - should handle global timeouts.request', async () => {
  const script = () => ({
    timeout: undefined,

    method: delayed,
  });

  const application = createApplication({ request: 10 });

  const procedure = new Procedure(script, 'method', application);

  await assert.rejects(
    () => procedure.invoke({}, { waitTime: 20 }),
    new Error('Timeout of 10ms reached'),
  );
});

// Errors with a code of Metacom that their author never meant for a client
const foreignErrors = () => {
  const driver = new Error('duplicate key alice@example.com');
  driver.code = 11000;
  const wrong = new RangeError('Row 7 of accounts');
  wrong.code = 404;
  const thrown = { code: 403, message: 'not an error' };
  const timeout = new DOMException('Timed out reading /srv', 'TimeoutError');
  const dns = new Error('queryA ETIMEOUT db.internal.example');
  dns.code = 'ETIMEOUT';
  const refused = new Error('Role of alice is unknown');
  refused.code = 'EPROTECTION';
  return [driver, wrong, thrown, timeout, dns, refused];
};

const failing = (error) => () => ({
  method: async () => {
    throw error;
  },
});

test('only errors of the application keep their code', async () => {
  const app = createApplication();
  for (const error of foreignErrors()) {
    const proc = new Procedure(failing(error), 'method', app);
    const caught = await proc.invoke({}).catch((reason) => reason);
    assert.strictEqual(caught.code, undefined);
    // The server log gets the text and the stack of the original
    assert.strictEqual(caught.message, error.message);
    assert.strictEqual(caught.cause, error);
    if (error.stack) assert.strictEqual(caught.stack, error.stack);
  }
  const denied = new metautil.Error('Denied', { code: 403 });
  const assigned = Object.assign(new metautil.Error('Gone'), { code: 410 });
  const system = Object.assign(new Error('No file'), { code: 'ENOENT' });
  for (const error of [denied, assigned, system]) {
    const proc = new Procedure(failing(error), 'method', app);
    const caught = await proc.invoke({}).catch((reason) => reason);
    assert.strictEqual(caught, error);
  }
});

test('timeouts and refusals of Metacom keep their code', async () => {
  const { port1, port2 } = new MessageChannel();
  const near = new MetacomPeer({ port: port1 });
  const far = new MetacomPeer({ port: port2 });
  far.register('unit', { wait: () => new Promise(() => {}) });
  try {
    await Promise.all([near.open(), far.open()]);
    const calls = {
      ETIMEOUT: () => near.call('unit', 'wait', {}, { timeout: 10 }),
      EPROTECTION: () => new Context(null).exportBinding('label'),
    };
    for (const code of Object.keys(calls)) {
      const error = await calls[code]().catch((reason) => reason);
      assert.strictEqual(error.code, code);
      const proc = new Procedure(failing(error), 'method', createApplication());
      const caught = await proc.invoke({}).catch((reason) => reason);
      assert.strictEqual(caught, error);
    }
  } finally {
    near.close();
    far.close();
  }
});

test('the reason of a cancelled call keeps its code', async () => {
  const reason = Object.assign(new Error('Too late'), { code: 'ETIMEOUT' });
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const script = () => ({
    method: async () => {
      controller.abort(reason);
      context.signal.throwIfAborted();
    },
  });
  const proc = new Procedure(script, 'method', createApplication());
  const caught = await proc.invoke(context).catch((error) => error);
  assert.strictEqual(caught, reason);
});

test('a failing limit key keeps its numeric code inside', async () => {
  for (const error of foreignErrors()) {
    const app = createApplication();
    app.services = { clientLimits: () => [{}] };
    app.limitKey = () => {
      throw error;
    };
    const proc = new Procedure(failing(error), 'method', app);
    const caught = await proc.enter({ client: {} }).catch((reason) => reason);
    assert.strictEqual(caught.code, undefined);
    assert.strictEqual(caught.cause, error);
    assert.strictEqual(app.calls.size, 0);
  }
});

// Data that only looks like an error
const LOOKALIKE = JSON.stringify({
  constructor: { name: 'Error' },
  message: 'text',
  code: 401,
  stack: 'line 1\nline 2',
});

test('a result is an error by its type and not by its fields', async () => {
  const app = createApplication();
  const data = JSON.parse(LOOKALIKE);
  const run = (result, returns) => {
    const script = () => ({ returns, method: async () => result });
    return new Procedure(script, 'method', app).invoke({});
  };
  await assert.rejects(run(data, 'number'), /^Error: Invalid result type/);
  await assert.rejects(run(data, { name: 'string' }), /Invalid result type/);
  assert.strictEqual(await run(data), data);
  // Application code runs in a context with errors of its own
  const foreign = vm.runInNewContext(`new TypeError('Wrong')`);
  for (const error of [foreign, new RangeError('Far'), new metautil.Error()]) {
    assert.strictEqual(await run(error, 'number'), error);
  }
});

test('an error of a class with any name is passed on as an error', async () => {
  class NotFound extends metautil.Error {}
  const error = new NotFound('No room', { code: 404 });
  const app = createApplication();
  const script = () => ({ method: async () => error });
  const endpoints = [
    new Procedure(script, 'method', app),
    new ServiceProcedure(async () => error, 'public', app, NO_LIMITS),
  ];
  const guarded = createApplication();
  guarded.guard = async () => error;
  endpoints.push(new Procedure(script, 'method', guarded));
  for (const endpoint of endpoints) {
    const result = await endpoint.invoke({}, {});
    assert.ok(result instanceof metautil.Error);
    assert.ok(metautil.isError(result));
    assert.strictEqual(result.message, 'No room');
    assert.strictEqual(result.code, 404);
    assert.strictEqual(result.cause, error);
  }
});

test('a guard refuses with an error and not with its lookalike', async () => {
  const app = createApplication();
  const denials = [JSON.parse(LOOKALIKE), new Error('Denied')];
  app.guard = async () => denials.shift();
  const script = () => ({ method: async () => DONE });
  const proc = new Procedure(script, 'method', app);
  await assert.rejects(proc.invoke({}), /returns an error or nothing/);
  assert.strictEqual((await proc.invoke({})).message, 'Denied');
});

test('the answer to wrong arguments names a few mismatches', async () => {
  const script = () => ({
    parameters: { list: { array: 'string' } },
    method: async () => DONE,
  });
  const proc = new Procedure(script, 'method', createApplication());
  const error = await proc.invoke({}, { list: new Array(1000).fill(1) });
  assert.strictEqual(error.code, 400);
  assert.match(error.message, /"list\[0\]".*; and 990 more$/);
  assert.ok(error.message.length < 1000);
  const short = await proc.invoke({}, { list: [1, 2] });
  assert.match(short.message, /"list\[1\]" not of expected type: string$/);
});

test('wrong arguments are named as they are, but not in the log', async () => {
  const persian = '\u0646\u0645\u06cc\u200c\u0634\u0648\u062f';
  const script = () => ({
    parameters: { text: { type: 'string', validate: () => `${persian}\nb` } },
    method: async () => DONE,
  });
  const proc = new Procedure(script, 'method', createApplication());
  const error = await proc.invoke({}, { text: 'a' });
  assert.ok(error.message.endsWith(`${persian}\nb`), error.message);
  const name = 'a\r\n\x1b[2Kb';
  const named = await proc.invoke({}, { text: 'a', [name]: 1 });
  assert.ok(named.message.includes(name), named.message);
  const [line, ...frames] = named.stack.split('\n');
  assert.ok(line.includes('a\\u{d}\\u{a}\\u{1b}[2Kb'), line);
  assert.ok(frames.length > 0);
  assert.ok(frames.every((frame) => frame.startsWith('    at ')));
});
