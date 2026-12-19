'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const metautil = require('metautil');
const { Procedure } = require('../lib/procedure.js');
const { Queue } = require('../lib/queue.js');
const { Calls } = require('../lib/calls.js');

const DONE = 'success';

const createApplication = (timeouts = {}) => ({
  finalization: false,
  calls: new Calls(),
  semaphore: new Queue({ concurrency: 10, size: 0, timeout: 0 }),
  services: { clientLimit: () => null },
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
  assert.strictEqual(app.calls.active.size, 0);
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
