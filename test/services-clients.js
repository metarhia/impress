'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { delay } = require('metautil');
const { createQueue } = require('../lib/queue.js');
const {
  application,
  prepare,
  queue,
  callMethod,
  waitFor,
  aborted,
} = require('./helpers/services.js');

// Without a key function the limits count the calls of an address
let addresses = 0;
const createClient = () => ({ source: `192.0.2.${++addresses}` });

const countOf = (scope, client) => {
  const { counts } = application.services;
  return counts.get(`${scope}.${client.source}`) ?? 0;
};

// Handlers that wait until the test lets them go
const createGate = () => {
  const gate = { started: 0, releases: [] };
  gate.handler = async () => {
    gate.started++;
    await new Promise((resolve) => {
      gate.releases.push(resolve);
    });
    return 'done';
  };
  gate.open = () => {
    for (const release of gate.releases) release();
    gate.releases = [];
  };
  return gate;
};

test('clients - IPv6 addresses in one /64 share the limit', async () => {
  prepare({ client: 1 });
  application.register('svc', { run: async () => 'done' });
  const proc = application.getMethod('svc', '*', 'run');
  const context = (source) => ({ client: { source } });
  const held = context('2001:0DB8:0000:1:2:3:4:5');
  await proc.enter(held);
  const run = (source) => callMethod('svc', 'run', context(source));
  await assert.rejects(run('2001:db8:0:1::9'), { code: 429 });
  await assert.rejects(run('2001:db8::1:0:0:0:1'), { code: 429 });
  assert.strictEqual(await run('2001:db8:0:2::9'), 'done');
  application.setLimitKey(({ client }) => client.source);
  assert.strictEqual(await run('2001:db8:0:1::9'), 'done');
  proc.leave(held);
  assert.strictEqual(application.services.counts.size, 0);
});

test('clients - mapped addresses share the IPv4 limit', () => {
  prepare();
  const key = (source) => application.limitKey({ client: { source } });
  assert.strictEqual(key('::ffff:192.0.2.1'), key('192.0.2.1'));
  assert.strictEqual(key('0:0:0:0:0:FFFF:c000:201'), key('192.0.2.1'));
  assert.notStrictEqual(key('::ffff:192.0.2.2'), key('192.0.2.1'));
  assert.strictEqual(key('::192.0.2.1'), key('::1'));
  // Not every interface has a name that net.isIPv6 takes
  assert.strictEqual(key('fe80::1%docker_gwbridge'), key('fe80::2%eth0'));
  assert.strictEqual(key(undefined), '');
});

const LEVELS = [
  ['application', { client: 2 }, ''],
  ['unit', { units: { svc: { client: 2 } } }, 'svc'],
  [
    'method',
    { units: { svc: { methods: { run: { client: 2 } } } } },
    'svc/run',
  ],
];

for (const [level, services, scope] of LEVELS) {
  test(`clients - the ${level} limit refuses with 429`, async () => {
    prepare(services);
    const gate = createGate();
    application.register('svc', { run: gate.handler });
    const client = createClient();
    const context = () => ({ client });
    const first = callMethod('svc', 'run', context());
    const second = callMethod('svc', 'run', context());
    await waitFor(() => gate.started === 2);
    const free = application.semaphore.counter;
    const third = callMethod('svc', 'run', context());
    await assert.rejects(third, { code: 429, message: 'Too many requests' });
    assert.strictEqual(application.semaphore.counter, free);
    assert.strictEqual(countOf(scope, client), 2);
    gate.open();
    await Promise.all([first, second]);
    assert.strictEqual(countOf(scope, client), 0);
    const again = callMethod('svc', 'run', context());
    await waitFor(() => gate.started === 3);
    gate.open();
    assert.strictEqual(await again, 'done');
  });
}

test('clients - one client at its limit does not affect another', async () => {
  prepare({ units: { svc: { client: 1 } } });
  const gate = createGate();
  application.register('svc', { run: gate.handler });
  const a = createClient();
  const b = createClient();
  const first = callMethod('svc', 'run', { client: a });
  await waitFor(() => gate.started === 1);
  await assert.rejects(callMethod('svc', 'run', { client: a }), { code: 429 });
  const other = callMethod('svc', 'run', { client: b });
  await waitFor(() => gate.started === 2);
  await assert.rejects(callMethod('svc', 'run', { client: b }), { code: 429 });
  gate.open();
  await Promise.all([first, other]);
  assert.strictEqual(countOf('svc', a), 0);
  assert.strictEqual(countOf('svc', b), 0);
});

test('clients - calls without a client are not limited', async () => {
  prepare({ client: 1, units: { svc: { client: 1 } } });
  const gate = createGate();
  application.register('svc', { run: gate.handler });
  const calls = [];
  for (let i = 0; i < 5; i++) calls.push(callMethod('svc', 'run', {}));
  calls.push(callMethod('svc', 'run', { client: null }));
  await waitFor(() => gate.started === 6);
  gate.open();
  await Promise.all(calls);
});

// More calls of one client than the default limit admits
const flood = async (services) => {
  prepare(services);
  const wide = { concurrency: 300, size: 300, timeout: 1000 };
  application.semaphore = createQueue(wide);
  const gate = createGate();
  const run = gate.handler;
  application.register('svc', { run, quick: async () => 'quick' });
  const client = createClient();
  const calls = [];
  for (let i = 0; i < 262; i++) {
    calls.push(callMethod('svc', 'run', { client }));
  }
  const settled = Promise.allSettled(calls);
  await waitFor(() => gate.started >= 256);
  const count = countOf('', client);
  const other = { client: createClient() };
  assert.strictEqual(await callMethod('svc', 'quick', other), 'quick');
  gate.open();
  const results = await settled;
  const refused = results.filter((item) => item.status === 'rejected');
  assert.strictEqual(application.services.counts.size, 0);
  return { count, codes: refused.map((item) => item.reason.code) };
};

test('clients - 256 calls of one client run without a setting', async () => {
  const limited = { count: 256, codes: new Array(6).fill(429) };
  assert.deepStrictEqual(await flood(undefined), limited);
  assert.deepStrictEqual(await flood({ timeout: 1000 }), limited);
});

test('clients - zero switches the default limit off', async () => {
  const unlimited = { count: 0, codes: [] };
  assert.deepStrictEqual(await flood({ client: 0 }), unlimited);
});

test('clients - limits are checked in order, released in reverse', async () => {
  const services = {
    client: 3,
    units: { svc: { client: 2, methods: { run: { client: 1 } } } },
  };
  prepare(services);
  const gate = createGate();
  application.register('svc', { run: gate.handler, other: gate.handler });
  const client = createClient();
  const first = callMethod('svc', 'run', { client });
  await waitFor(() => gate.started === 1);
  assert.deepStrictEqual(
    ['', 'svc', 'svc/run'].map((scope) => countOf(scope, client)),
    [1, 1, 1],
  );
  // refused by the method limit: the application and unit counts come back
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 429 });
  assert.deepStrictEqual(
    ['', 'svc', 'svc/run'].map((scope) => countOf(scope, client)),
    [1, 1, 1],
  );
  const second = callMethod('svc', 'other', { client });
  await waitFor(() => gate.started === 2);
  // refused by the unit limit: the method count was never taken
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 429 });
  assert.strictEqual(countOf('svc/run', client), 1);
  assert.strictEqual(countOf('svc', client), 2);
  assert.strictEqual(countOf('', client), 2);
  gate.open();
  await Promise.all([first, second]);
});

test('clients - the application limit is checked first', async () => {
  prepare({ client: 1, units: { svc: { client: 5 } } });
  const gate = createGate();
  application.register('svc', { run: gate.handler });
  const client = createClient();
  const first = callMethod('svc', 'run', { client });
  await waitFor(() => gate.started === 1);
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 429 });
  assert.strictEqual(countOf('svc', client), 1);
  gate.open();
  await first;
});

test('clients - a failed queue wait gives the counts back', async () => {
  const small = { concurrency: 1, size: 0, timeout: 10 };
  prepare({ client: 5, units: { svc: { client: 5, queue: small } } });
  const gate = createGate();
  application.register('svc', { run: gate.handler });
  const client = createClient();
  const first = callMethod('svc', 'run', { client });
  await waitFor(() => gate.started === 1);
  await assert.rejects(callMethod('svc', 'run', { client }), /queue is full/);
  assert.strictEqual(countOf('svc', client), 1);
  assert.strictEqual(countOf('', client), 1);
  gate.open();
  await first;
  assert.strictEqual(countOf('svc', client), 0);
});

test('clients - a refused call during shutdown leaves no count', async () => {
  prepare({ client: 5 });
  application.register('svc', { run: async () => 1 });
  const client = createClient();
  await application.calls.close();
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 503 });
  assert.strictEqual(countOf('', client), 0);
});

test('clients - the count is freed when the handler fails', async () => {
  prepare({ client: 1 });
  const fail = async () => {
    throw new Error('failed');
  };
  application.register('svc', { fail });
  const client = createClient();
  await assert.rejects(callMethod('svc', 'fail', { client }), /failed/);
  assert.strictEqual(countOf('', client), 0);
});

test('timeout holds both limits until the handler settles', async () => {
  const small = { concurrency: 1, size: 0, timeout: 0 };
  prepare({ client: 1, queue: small, timeout: 20 });
  const gate = createGate();
  const remove = application.register('svc', { run: gate.handler });
  const client = createClient();
  await assert.rejects(callMethod('svc', 'run', { client }), {
    code: 'ETIMEOUT',
  });
  remove();
  application.register('svc', { run: async () => 42 });
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 429 });
  await assert.rejects(
    callMethod('svc', 'run', { client: createClient() }),
    /queue is full/,
  );
  assert.strictEqual(gate.started, 1);
  gate.open();
  await waitFor(() => countOf('', client) === 0);
  assert.strictEqual(application.semaphore.counter, queue.concurrency);
  assert.strictEqual(await callMethod('svc', 'run', { client }), 42);
});

test('cancelling a queued call immediately restores capacity', async () => {
  const small = { concurrency: 1, size: 1, timeout: 3000 };
  const methods = { run: { queue: small } };
  const unit = { methods, queue: { concurrency: 2, size: 0, timeout: 0 } };
  prepare({ client: 1, units: { svc: unit } });
  const gate = createGate();
  application.register('svc', { run: gate.handler, other: async () => 42 });
  const holder = callMethod('svc', 'run', { client: createClient() });
  await waitFor(() => gate.started === 1);
  const client = createClient();
  const controller = new AbortController();
  const queued = callMethod('svc', 'run', {
    client,
    signal: controller.signal,
  });
  assert.strictEqual(application.semaphore.counter, queue.concurrency - 1);
  assert.strictEqual(
    await callMethod('svc', 'other', { client: createClient() }),
    42,
  );
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.strictEqual(await callMethod('svc', 'other', { client }), 42);
  assert.strictEqual(gate.started, 1);
  gate.open();
  await holder;
});

const createWaiter = () => {
  const waiter = { started: false };
  waiter.handler = async (args, context) => {
    waiter.started = true;
    return aborted(context.signal);
  };
  return waiter;
};

test('clients - a cancelled call frees the count', async () => {
  prepare({ client: 1 });
  const waiter = createWaiter();
  application.register('svc', { wait: waiter.handler });
  const client = createClient();
  const controller = new AbortController();
  const context = { client, signal: controller.signal };
  const call = callMethod('svc', 'wait', context);
  await waitFor(() => waiter.started);
  assert.strictEqual(countOf('', client), 1);
  controller.abort({ code: 'ECANCELED' });
  assert.deepStrictEqual(await call, { code: 'ECANCELED' });
  assert.strictEqual(countOf('', client), 0);
});

test('clients - a call aborted before the handler frees it', async () => {
  prepare({ client: 1 });
  const waiter = createWaiter();
  application.register('svc', { wait: waiter.handler });
  const client = createClient();
  const controller = new AbortController();
  const context = { client, signal: controller.signal };
  const call = callMethod('svc', 'wait', context);
  controller.abort({ code: 'ECANCELED' });
  await assert.rejects(call, { code: 'ECANCELED' });
  assert.strictEqual(waiter.started, false);
  assert.strictEqual(countOf('', client), 0);
});

test('clients - a call left before invoke frees the count', async () => {
  prepare({ client: 1 });
  application.register('svc', { run: async () => 1 });
  const client = createClient();
  const context = { client };
  const proc = application.getMethod('svc', '*', 'run');
  await proc.enter(context);
  assert.strictEqual(countOf('', client), 1);
  proc.leave(context);
  assert.strictEqual(countOf('', client), 0);
});

test('clients - a shutdown abort frees the count', async () => {
  prepare({ client: 1 });
  const waiter = createWaiter();
  application.register('svc', { wait: waiter.handler });
  const client = createClient();
  const call = callMethod('svc', 'wait', { client });
  await waitFor(() => waiter.started);
  await application.calls.close();
  assert.strictEqual((await call).code, 503);
  assert.strictEqual(countOf('', client), 0);
});

test('clients - counters return to zero after many calls', async () => {
  const services = { client: 3, units: { svc: { client: 2 } } };
  prepare(services);
  const mixed = async (args, context) => {
    await delay(1);
    if (args.fail) throw new Error('failed');
    return context.client === null;
  };
  application.register('svc', { mixed });
  const clients = [];
  for (let i = 0; i < 20; i++) clients.push(createClient());
  const settled = [];
  for (let round = 0; round < 25; round++) {
    for (let i = 0; i < clients.length; i++) {
      const args = { fail: (round + i) % 3 === 0 };
      settled.push(callMethod('svc', 'mixed', { client: clients[i] }, args));
    }
  }
  await Promise.allSettled(settled);
  assert.strictEqual(application.services.counts.size, 0);
});
