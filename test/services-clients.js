'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const wt = require('node:worker_threads');
const cwd = process.cwd();

const thread = { application: true };
wt.workerData = { id: 1, kind: 'server', root: cwd, path: cwd, thread };

const { Semaphore, delay } = require('metautil');
const application = require('../lib/application.js');
const { Calls } = require('../lib/procedure.js');

const queue = { concurrency: 20, size: 20, timeout: 100 };

const prepare = (services = undefined, request = 1000) => {
  const timeouts = { request };
  application.config = { network: { timeouts, queue }, services };
  application.semaphore = new Semaphore(queue);
  application.finalization = false;
  application.calls = new Calls();
  application.units.clear();
  application.queues.clear();
  application.clients.clear();
};

const createClient = () => ({ name: 'client' });

// The sequence Metacom runs for one call
const callMethod = async (unit, name, context, args = {}) => {
  const proc = application.getMethod(unit, '*', name);
  await proc.enter(context);
  try {
    return await proc.invoke(context, args);
  } finally {
    proc.leave(context);
  }
};

const countOf = (scope, client) => {
  const limit = application.clients.get(scope);
  if (!limit) return 0;
  return limit.counts.get(client) ?? 0;
};

const waitFor = async (check) => {
  const limit = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > limit) throw new Error('waitFor timed out');
    await delay(2);
  }
};

const aborted = (signal) =>
  new Promise((resolve) => {
    const onAbort = () => resolve(signal.reason);
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });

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

test('clients - services without client keep no counters', async () => {
  prepare({ units: { svc: { timeout: 100 } } });
  application.register('svc', { run: async () => 1 });
  const client = createClient();
  await callMethod('svc', 'run', { client });
  assert.strictEqual(application.clients.size, 0);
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
  application.finalization = true;
  await assert.rejects(callMethod('svc', 'run', { client }), { code: 503 });
  assert.strictEqual(countOf('', client), 0);
  application.finalization = false;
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

test('clients - a timeout frees the count, the handler runs on', async () => {
  prepare({ client: 1, timeout: 20 });
  let finished = false;
  const stubborn = async () => {
    await delay(150);
    finished = true;
  };
  application.register('svc', { stubborn });
  const client = createClient();
  await assert.rejects(callMethod('svc', 'stubborn', { client }), {
    code: 'ETIMEOUT',
  });
  assert.strictEqual(finished, false);
  assert.strictEqual(countOf('', client), 0);
  await assert.rejects(callMethod('svc', 'stubborn', { client }), {
    code: 'ETIMEOUT',
  });
  await waitFor(() => finished);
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
  await application.calls.terminate();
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
  for (const client of clients) {
    for (const scope of ['', 'svc']) {
      const limit = application.clients.get(scope);
      assert.strictEqual(limit.counts.has(client), false);
    }
  }
});
