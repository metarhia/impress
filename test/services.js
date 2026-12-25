'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const {
  application,
  prepare,
  queue,
  callProc,
  callMethod,
  waitFor,
  aborted,
} = require('./helpers/services.js');

const { delay } = require('metautil');
const { createQueue } = require('../lib/queue.js');
const { Procedure, ServiceProcedure } = require('../lib/procedure.js');
const { Calls } = require('../lib/calls.js');
const { Code } = require('../lib/code.js');

test('services - register, call, introspect and remove', async () => {
  prepare();
  const add = async ({ a, b }) => a + b;
  const unregister = application.register('math', { add });
  assert.strictEqual(typeof unregister, 'function');
  assert.strictEqual(await callMethod('math', 'add', {}, { a: 2, b: 3 }), 5);
  const intro = application.introspect(['math']);
  assert.deepStrictEqual(Object.keys(intro.math), ['add']);
  assert.deepStrictEqual(intro.math.add, ['a', 'b']);
  unregister();
  assert.strictEqual(application.getMethod('math', '*', 'add'), null);
  assert.deepStrictEqual(application.introspect(['math']), {});
  assert.strictEqual(application.services.units.size, 0);
  unregister();
});

test('discovery names arguments without their defaults', () => {
  prepare();
  const find = async ({ text, limit = 10, tags = [] }) => [text, limit, tags];
  const nested = async ({ page: { size } }) => size;
  application.register('search', { find, nested });
  const { search } = application.introspect(['search']);
  assert.deepStrictEqual(search.find, ['text', 'limit', 'tags']);
  assert.deepStrictEqual(search.nested, []);
});

test('discovery describes each unit and version once', () => {
  prepare();
  application.register('math', { add: async ({ a, b }) => a + b });
  const units = ['math', 'math.2', 'math.2.a', 'math.2.b', 'math'];
  const intro = application.introspect(units);
  assert.deepStrictEqual(Object.keys(intro), ['math', 'math.2']);
  assert.deepStrictEqual(intro['math.2'], intro.math);
});

test('discovery refuses a list that is too long with 400', async () => {
  prepare();
  application.register('math', { add: async ({ a, b }) => a + b });
  const names = (count) =>
    Array.from({ length: count }, (item, i) => `math.${i}`);
  const accepted = await callMethod('system', 'introspect', {}, names(64));
  assert.strictEqual(Object.keys(accepted).length, 64);
  const refused = [names(65), ['m'.repeat(1025)], [1], {}];
  for (const units of refused) {
    const reply = await callMethod('system', 'introspect', {}, units);
    assert.strictEqual(reply.code, 400);
  }
  // Applications publish introspect as a method of their own too
  assert.throws(() => application.introspect(names(65)), { code: 400 });
});

test('discovery waits in the application queue and stops with it', async () => {
  prepare();
  const single = createQueue({ concurrency: 1, size: 1, timeout: 1000 });
  application.semaphore = single;
  single.take();
  const pending = callMethod('system', 'introspect', {}, ['svc']);
  assert.strictEqual(single.pending, 1);
  const refused = assert.rejects(pending, { code: 503 });
  application.finalization = true;
  await application.calls.close();
  await refused;
  assert.strictEqual(single.pending, 0);
  single.leave();
  assert.ok(single.empty);
});

test('services - an unlisted method is not found', () => {
  prepare();
  const listed = async () => 'listed';
  const methods = { listed };
  application.register('lib', methods);
  assert.ok(application.getMethod('lib', '*', 'listed'));
  assert.strictEqual(application.getMethod('lib', '*', 'hidden'), null);
  assert.strictEqual(application.getMethod('lib', '*', 'constructor'), null);
  assert.strictEqual(application.getMethod('other', '*', 'listed'), null);
});

test('services - access defaults to public and follows options', () => {
  prepare();
  const method = async () => 0;
  application.register('open', { method });
  application.register('closed', { method }, { access: 'session' });
  const open = application.getMethod('open', '*', 'method');
  assert.strictEqual(open.access, 'public');
  const closed = application.getMethod('closed', '*', 'method');
  assert.strictEqual(closed.access, 'session');
});

test('registration installs exactly the values it validated', async () => {
  prepare();
  let reads = 0;
  let checks = 0;
  const methods = {
    get read() {
      const value = ++reads;
      return async () => value;
    },
  };
  const options = {
    get access() {
      return ++checks === 1 ? 'session' : 'public';
    },
  };
  application.register('files', methods, options);
  assert.strictEqual(
    application.getMethod('files', '*', 'read').access,
    'session',
  );
  assert.strictEqual(await callMethod('files', 'read'), 1);
  assert.strictEqual(reads, 1);
  assert.strictEqual(checks, 1);
});

test('a failed registration leaves the previous unit intact', async () => {
  prepare();
  const remove = application.register('files', { read: async () => 1 });
  const before = application.introspect(['files']);
  const methods = {
    read: async ({ key }) => key,
    get write() {
      throw new Error('Failed to load write');
    },
  };
  assert.throws(() => application.register('files', methods), /Failed to load/);
  assert.deepStrictEqual(application.introspect(['files']), before);
  assert.strictEqual(await callMethod('files', 'read'), 1);
  remove();
  assert.deepStrictEqual(application.introspect(['files']), {});
});

test('services - invalid registration changes nothing', () => {
  prepare();
  const good = async () => 0;
  const bad = [
    ['', { good }],
    ['a.b', { good }],
    ['a/b', { good }],
    ['unit', null],
    ['unit', [good]],
    ['unit', { good, bad: 1 }],
    ['unit', { 'a/b': good }],
  ];
  assert.throws(() => application.register('unit', {}), {
    name: 'TypeError',
    message: /service\.methods/,
  });
  for (const [unit, methods] of bad) {
    assert.throws(() => application.register(unit, methods), TypeError);
  }
  for (const access of ['', 'admin', null]) {
    assert.throws(() => application.register('unit', { good }, { access }));
  }
  assert.throws(() => application.register('unit', { good }, { access: 1 }));
  const typo = { acess: 'session' };
  assert.throws(() => application.register('unit', { good }, typo), TypeError);
  assert.throws(() => application.register('unit', { good }, null), TypeError);
  assert.throws(() => application.register('unit', { good }, 'x'), TypeError);
  assert.strictEqual(application.services.units.size, 0);
});

test('services - protect is a boolean option', () => {
  prepare();
  const good = async () => 0;
  for (const protect of ['yes', 1, null, {}]) {
    const options = { protect };
    assert.throws(() => application.register('unit', { good }, options));
  }
  assert.strictEqual(application.services.units.size, 0);
  application.register('plain', { good });
  application.register('shut', { good }, { protect: true });
  application.register('open', { good }, { protect: false });
  assert.strictEqual(
    application.getMethod('plain', '*', 'good').protect,
    false,
  );
  assert.strictEqual(application.getMethod('shut', '*', 'good').protect, true);
  assert.strictEqual(application.getMethod('open', '*', 'good').protect, false);
});

test('services - the selection holds the list and registrations', () => {
  prepare();
  application.config.protection = { protect: ['listed', 'part/one'] };
  const good = async () => 0;
  application.register('part', { one: good, two: good });
  application.register('shut', { one: good, two: good }, { protect: true });
  application.register('open', { one: good });
  const names = {
    listed: true,
    'listed/any': true,
    'listed.2/any': true,
    'part/one': true,
    'part.1/one': true,
    'part/two': false,
    part: false,
    'shut/one': true,
    'shut/two': true,
    'shut.3/two': true,
    shut: false,
    'shut/other': false,
    'open/one': false,
    'system/introspect': false,
    'nothing/at': false,
  };
  for (const name of Object.keys(names)) {
    assert.strictEqual(application.isProtected(name), names[name], name);
  }
  const entry = application.getMethod('part', '*', 'one');
  assert.strictEqual(entry.protect, true);
  assert.strictEqual(application.getMethod('part', '*', 'two').protect, false);
});

test('services - the selection of a removed unit is gone', () => {
  prepare();
  const good = async () => 0;
  const first = application.register('svc', { one: good }, { protect: true });
  const second = application.register('svc', { two: good }, { protect: true });
  assert.strictEqual(application.isProtected('svc/one'), true);
  first();
  assert.strictEqual(application.isProtected('svc/one'), false);
  assert.strictEqual(application.isProtected('svc/two'), true);
  second();
  assert.strictEqual(application.isProtected('svc/two'), false);
  const newer = application.register('svc', { one: good }, { protect: true });
  const older = application.register('svc', { one: good });
  newer();
  assert.strictEqual(application.isProtected('svc/one'), false);
  older();
  assert.strictEqual(application.services.units.size, 0);
  assert.strictEqual(application.isProtected('svc/one'), false);
});

test('services - removal is identity checked', async () => {
  prepare();
  const first = async () => 'first';
  const second = async () => 'second';
  const other = async () => 'other';
  const removeFirst = application.register('svc', { name: first, keep: other });
  const removeSecond = application.register('svc', { name: second });
  assert.strictEqual(await callMethod('svc', 'name'), 'second');
  removeFirst();
  assert.strictEqual(await callMethod('svc', 'name'), 'second');
  assert.strictEqual(application.getMethod('svc', '*', 'keep'), null);
  removeSecond();
  assert.strictEqual(application.getMethod('svc', '*', 'name'), null);
  const removeAgain = application.register('svc', { name: first });
  removeFirst();
  removeSecond();
  assert.strictEqual(await callMethod('svc', 'name'), 'first');
  removeAgain();
  assert.strictEqual(application.services.units.size, 0);
});

test('services - registered method shadows an API file', async (t) => {
  prepare();
  application.createSandbox();
  const { api } = application;
  const script = async () => () => ({
    access: 'public',
    name: async () => 'file',
    other: async () => 'other',
  });
  t.mock.method(api, 'createScript', script);
  const file = path.join(api.path, 'shadow.js');
  await api.change(file);
  const name = async () => 'service';
  const unregister = application.register('shadow', { name });
  assert.strictEqual(await callMethod('shadow', 'name'), 'service');
  const intro = application.introspect(['shadow']);
  assert.deepStrictEqual(Object.keys(intro.shadow), ['name', 'other']);
  // A reload of the file does not take the name back
  await api.change(file);
  assert.strictEqual(await callMethod('shadow', 'name'), 'service');
  unregister();
  assert.strictEqual(await callMethod('shadow', 'name'), 'file');
  api.delete(file);
});

test('services - registration is refused while finalizing', () => {
  prepare();
  const method = async () => 0;
  const unregister = application.register('late', { method });
  application.finalization = true;
  assert.throws(() => application.register('later', { method }), {
    code: 503,
  });
  unregister();
  assert.strictEqual(application.services.units.size, 0);
});

test('services - register is refused without an application server', () => {
  prepare();
  const method = async () => 0;
  const kind = application.kind;
  application.kind = 'worker';
  try {
    assert.throws(() => application.register('unit', { method }));
  } finally {
    application.kind = kind;
  }
  assert.strictEqual(application.services.units.size, 0);
});

test('services - the sandbox application registers detached', async () => {
  prepare();
  application.console = console;
  application.resources = {};
  application.createSandbox();
  const host = application.sandbox.application;
  const { register } = host;
  const methods = vm.runInNewContext('({ method: async () => 42 })');
  const unregister = register('sand', methods);
  assert.strictEqual(await callMethod('sand', 'method'), 42);
  const intro = await host.introspect(['sand']);
  assert.deepStrictEqual(Object.keys(intro.sand), ['method']);
  unregister();
  assert.strictEqual(application.getMethod('sand', '*', 'method'), null);
});

test('services - timeout aborts the signal with ETIMEOUT', async () => {
  prepare({ timeout: 20, queue });
  let reason = null;
  const slow = async (args, context) => {
    reason = await aborted(context.signal);
    return 'late';
  };
  application.register('svc', { slow });
  const call = callMethod('svc', 'slow');
  await assert.rejects(call, { code: 'ETIMEOUT' });
  await waitFor(() => reason !== null);
  assert.strictEqual(reason.code, 'ETIMEOUT');
});

test('services - timeout resolves method, unit, section, request', async () => {
  const services = {
    timeout: 30,
    units: {
      u: { timeout: 60, methods: { m: { timeout: 90 } } },
    },
  };
  prepare(services, 10);
  const method = async () => 0;
  application.register('u', { m: method, n: method });
  application.register('v', { m: method });
  const timeoutOf = (unit, name) =>
    application.getMethod(unit, '*', name).timeout;
  assert.strictEqual(timeoutOf('u', 'm'), 90);
  assert.strictEqual(timeoutOf('u', 'n'), 60);
  assert.strictEqual(timeoutOf('v', 'm'), 30);
  prepare(undefined, 10);
  application.register('v', { m: method });
  assert.strictEqual(timeoutOf('v', 'm'), 10);
});

test('services - timeout 0 outlives the request timeout', async () => {
  const units = { long: { timeout: 0, queue: { ...queue, concurrency: 1 } } };
  prepare({ units }, 20);
  const method = async (args, context) => {
    await delay(80);
    return context.signal.aborted ? 'aborted' : 'done';
  };
  application.register('long', { method });
  assert.strictEqual(await callMethod('long', 'method'), 'done');
});

test('services - a caller signal reaches the handler', async () => {
  prepare();
  const method = async (args, context) => aborted(context.signal);
  application.register('svc', { method });
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const call = callMethod('svc', 'method', context);
  await delay(5);
  const reason = { code: 'ECANCELED' };
  controller.abort(reason);
  assert.strictEqual(await call, reason);
  const done = new AbortController();
  done.abort(reason);
  await assert.rejects(callMethod('svc', 'method', { signal: done.signal }));
});

test('services - unit and method queues bound concurrency', async () => {
  const small = { concurrency: 1, size: 1, timeout: 30 };
  const units = { q: { queue: small, methods: { one: { queue: small } } } };
  prepare({ units });
  let running = 0;
  let peak = 0;
  const work = async () => {
    running++;
    peak = Math.max(peak, running);
    await delay(15);
    running--;
    return 'ok';
  };
  application.register('q', { one: work, two: work });
  const results = await Promise.allSettled([
    callMethod('q', 'two'),
    callMethod('q', 'one'),
    callMethod('q', 'two'),
  ]);
  const statuses = results.map((item) => item.status);
  assert.deepStrictEqual(statuses, ['fulfilled', 'fulfilled', 'rejected']);
  assert.strictEqual(peak, 1);
  assert.strictEqual(application.services.queues.count, 0);
  assert.strictEqual(application.semaphore.counter, queue.concurrency);
});

test('services - every registration of a unit shares its queue', async () => {
  const small = { concurrency: 1, size: 0, timeout: 10 };
  prepare({ units: { shared: { queue: small } } });
  const gate = Promise.withResolvers();
  let isStarted = false;
  const hold = () => {
    isStarted = true;
    return gate.promise;
  };
  const quick = async () => 'ok';
  application.register('shared', { hold });
  application.register('shared', { quick }, { access: 'session' });
  const first = callMethod('shared', 'hold');
  await waitFor(() => isStarted);
  await assert.rejects(callMethod('shared', 'quick'), /queue is full/);
  gate.resolve();
  await first;
  assert.strictEqual(await callMethod('shared', 'quick'), 'ok');
});

test('services - a removed unit keeps its limit for its calls', async () => {
  const single = { concurrency: 1, size: 5, timeout: 1000 };
  prepare({ client: 5, queue: single });
  const { queues, counts } = application.services;
  const gate = Promise.withResolvers();
  let started = 0;
  const hold = () => {
    started++;
    return gate.promise;
  };
  const client = { source: '192.0.2.1' };
  const remove = application.register('svc', { hold });
  const running = callMethod('svc', 'hold', { client });
  const waiting = callMethod('svc', 'hold', { client });
  await waitFor(() => started === 1);
  remove();
  const removeNext = application.register('svc', { hold });
  remove();
  const next = callMethod('svc', 'hold', { client });
  await delay(5);
  assert.strictEqual(started, 1);
  gate.resolve();
  await Promise.all([running, waiting, next]);
  assert.strictEqual(started, 3);
  assert.ok(application.getMethod('svc', '*', 'hold'));
  removeNext();
  assert.strictEqual(queues.count, 0);
  assert.strictEqual(counts.size, 0);
});

const STOPPED = ['listener', 'clients', 'domain', 'storage', 'lib'];

const createClosing = (drain = async () => true) => {
  const stopped = [];
  const step = (name) => async () => void stopped.push(name);
  const server = { drain, close: step('clients') };
  const closing = {
    kind: 'server',
    finalization: false,
    calls: new Calls(),
    config: { lifecycle: { stop: 1000 }, services: { grace: 60 } },
    semaphore: createQueue(queue),
    listener: { close: step('listener') },
    server,
    domain: { stop: step('domain') },
    db: { stop: step('storage') },
    lib: { stop: step('lib') },
    providers: [],
  };
  closing.stopped = stopped;
  closing.shutdown = application.shutdown;
  return closing;
};

const serviceOf = (closing, handler) => {
  const limits = { timeout: 0, queues: [], clients: [] };
  return new ServiceProcedure(handler, 'public', closing, limits);
};

const track = () => {
  const state = { started: false };
  state.mark = () => void (state.started = true);
  state.ready = () => waitFor(() => state.started);
  return state;
};

test('shutdown drains replies within the remaining budget', async (t) => {
  const closing = createClosing(async (remaining) => {
    closing.stopped.push(remaining);
    return false;
  });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  closing.calls.close = async () => {
    now += 350.5;
  };
  closing.console = { warn: (message) => closing.stopped.push(message) };
  await closing.shutdown();
  const [remaining, warning, ...steps] = closing.stopped;
  // Half of the time that is left, the rest is for the stop hooks
  assert.strictEqual(remaining, 324);
  assert.match(warning, /RPC replies/);
  assert.deepStrictEqual(steps, STOPPED);
});

test('shutdown leaves clients that never close', async () => {
  const closing = createClosing();
  closing.config.lifecycle.stop = 100;
  const warnings = [];
  closing.console = { warn: (message) => warnings.push(message) };
  closing.server.close = () => new Promise(() => {});
  await closing.shutdown();
  assert.deepStrictEqual(warnings, ['Timed out closing connections']);
  const steps = STOPPED.filter((name) => name !== 'clients');
  assert.deepStrictEqual(closing.stopped, steps);
});

test('shutdown continues cleanup after a transport failure', async () => {
  const failure = new Error('Write failed');
  const closing = createClosing(async () => {
    throw failure;
  });
  closing.console = { error: (text) => closing.stopped.push(text) };
  await closing.shutdown();
  const [text, ...steps] = closing.stopped;
  assert.ok(text.startsWith('Error: Write failed\n    at '), text);
  assert.deepStrictEqual(steps, STOPPED);
});

test('shutdown goes on when the network fails to close', async () => {
  const closing = createClosing();
  const fail = (name) => async () => {
    throw new Error(name, { cause: new Error('Port is gone') });
  };
  const errors = [];
  closing.console = {
    error: (text) => {
      assert.ok(text.includes('\nCause: Error: Port is gone\n'), text);
      errors.push(text.split('\n')[0]);
    },
  };
  closing.listener.close = fail('listener');
  closing.server.close = fail('clients');
  closing.providers = new Map([['x', { stop: fail('provider') }]]);
  closing.logger = { close: async () => closing.stopped.push('logger') };
  await closing.shutdown();
  assert.deepStrictEqual(errors, [
    'Error: listener',
    'Error: clients',
    'Error: provider',
  ]);
  assert.deepStrictEqual(closing.stopped, [
    'domain',
    'storage',
    'lib',
    'logger',
  ]);
});

test('shutdown runs plain stop hooks and survives errors', async () => {
  const closing = createClosing();
  const errors = [];
  closing.console = { error: (message) => errors.push(message) };
  closing.execute = application.execute;
  closing.absolute = (name) => name;
  closing.domain = new Code('domain', closing);
  const fail = () => {
    throw new Error('sync');
  };
  const plain = () => closing.stopped.push('plain');
  const reject = () => Promise.reject(new Error('async'));
  const last = async () => closing.stopped.push('domain');
  closing.domain.set('plain.js', { stop: plain });
  closing.domain.set('throws.js', { stop: fail });
  closing.domain.set('rejects.js', { stop: reject });
  closing.domain.set('last.js', { stop: last });
  closing.logger = { close: () => closing.stopped.push('logger') };
  await closing.shutdown();
  assert.deepStrictEqual(closing.stopped, [
    'listener',
    'clients',
    'plain',
    'domain',
    'storage',
    'lib',
    'logger',
  ]);
  assert.strictEqual(errors.length, 2);
  assert.match(errors[0], /^Failed to execute method: Error: sync\n {4}at /);
  assert.match(errors[1], /^Failed to execute method: Error: async\n {4}at /);
});

test('shutdown - work inside the grace period completes', async () => {
  const closing = createClosing();
  const state = track();
  const work = async (args, context) => {
    state.mark();
    await delay(20);
    return context.signal.aborted ? 'aborted' : 'finished';
  };
  const call = callProc(serviceOf(closing, work));
  await state.ready();
  const shutdown = closing.shutdown();
  assert.strictEqual(closing.finalization, true);
  assert.strictEqual(await call, 'finished');
  await shutdown;
  assert.deepStrictEqual(closing.stopped, STOPPED);
});

test('shutdown - new calls are refused with 503', async () => {
  const closing = createClosing();
  const state = track();
  const proc = serviceOf(closing, async () => 'ok');
  const running = serviceOf(closing, async () => {
    state.mark();
    await delay(20);
  });
  const first = callProc(running);
  await state.ready();
  const shutdown = closing.shutdown();
  await assert.rejects(proc.enter({}), { code: 503 });
  assert.strictEqual(closing.semaphore.counter, queue.concurrency - 1);
  await first;
  await shutdown;
  assert.strictEqual(closing.semaphore.counter, queue.concurrency);
});

test('shutdown - a call queued before shutdown does not start', async () => {
  const closing = createClosing();
  closing.semaphore = createQueue({ concurrency: 1, size: 1, timeout: 500 });
  const state = track();
  let started = 0;
  const work = async () => {
    started++;
    state.mark();
    await delay(20);
  };
  const proc = serviceOf(closing, work);
  const first = callProc(proc);
  const second = callProc(proc);
  const refused = assert.rejects(second, { code: 503 });
  await state.ready();
  const shutdown = closing.shutdown();
  await first;
  await refused;
  await shutdown;
  assert.strictEqual(started, 1);
  assert.strictEqual(closing.semaphore.counter, 1);
});

test('shutdown - work still running after grace is cancelled', async () => {
  const closing = createClosing();
  const state = track();
  const context = {};
  const release = Promise.withResolvers();
  const work = async (args, context) => {
    state.mark();
    await release.promise;
    context.signal.throwIfAborted();
  };
  const call = callProc(serviceOf(closing, work), context);
  await state.ready();
  const shutdown = closing.shutdown();
  const reason = await aborted(context.signal);
  assert.strictEqual(reason.code, 503);
  assert.strictEqual(closing.calls.size, 1);
  assert.deepStrictEqual(closing.stopped, []);
  release.resolve();
  await assert.rejects(call, (error) => error === reason);
  await shutdown;
  assert.ok(closing.stopped.includes('storage'));
});

test('shutdown - settlement has no deadline', async () => {
  const closing = createClosing();
  closing.config.services.grace = 10;
  const state = track();
  let finished = false;
  const stubborn = async () => {
    state.mark();
    await delay(120);
    finished = true;
  };
  const call = callProc(serviceOf(closing, stubborn));
  await state.ready();
  await closing.shutdown();
  assert.strictEqual(finished, true);
  await call;
  assert.deepStrictEqual(closing.stopped, STOPPED);
});

test('shutdown - a timed out handler is still waited for', async () => {
  const closing = createClosing();
  closing.config.services.grace = 10;
  let finished = false;
  const stubborn = async () => {
    await delay(80);
    finished = true;
  };
  const limits = { timeout: 15, queues: [], clients: [] };
  const proc = new ServiceProcedure(stubborn, 'public', closing, limits);
  const call = callProc(proc);
  await assert.rejects(call, { code: 'ETIMEOUT' });
  assert.strictEqual(finished, false);
  await closing.shutdown();
  assert.strictEqual(finished, true);
});

test('shutdown - grace defaults to half of lifecycle.stop', async () => {
  const closing = createClosing();
  closing.config = { lifecycle: { stop: 100 } };
  let given;
  closing.calls.close = async (grace) => {
    given = grace;
  };
  await closing.shutdown();
  assert.strictEqual(given, 50);
});

test('shutdown - a call that starts after the abort is refused', async () => {
  const closing = createClosing();
  await closing.shutdown();
  const proc = serviceOf(closing, async () => 'ok');
  await assert.rejects(proc.invoke({}, {}), { code: 503 });
});

test('procedure - API files read context.signal', async () => {
  const calls = new Calls();
  const app = {
    calls,
    semaphore: createQueue(queue),
    services: { clientLimits: () => [] },
    timeouts: { request: 20 },
  };
  const script = (context) => ({
    method: async () => aborted(context.signal),
  });
  const procedure = new Procedure(script, 'method', app);
  const controller = new AbortController();
  const call = procedure.invoke({ signal: controller.signal }, {});
  await assert.rejects(call, { code: 'ETIMEOUT' });
  const again = procedure.invoke({}, {});
  await assert.rejects(again, { code: 'ETIMEOUT' });
  const reason = { code: 'ECANCELED' };
  const slow = new Procedure(script, 'method', app);
  slow.timeout = 0;
  const context = { signal: controller.signal };
  const waiting = slow.invoke(context, {});
  controller.abort(reason);
  assert.strictEqual(await waiting, reason);
});

test('procedure - the gate refuses calls while finalizing', async () => {
  const app = {
    config: {},
    calls: new Calls(),
    semaphore: createQueue(queue),
    services: { clientLimits: () => [] },
    timeouts: {},
  };
  const script = () => ({ method: async () => 1 });
  const procedure = new Procedure(script, 'method', app);
  await app.calls.close();
  await assert.rejects(procedure.enter({}), { code: 503 });
  assert.strictEqual(app.semaphore.counter, queue.concurrency);
});

const workerOf = (thread) => {
  const previous = application.thread;
  application.thread = thread ?? {};
  try {
    application.createSandbox();
    return application.sandbox.application.worker;
  } finally {
    application.thread = previous;
  }
};

test('services - worker.owner follows the planned thread', () => {
  prepare();
  application.console = console;
  application.resources = {};
  assert.strictEqual(workerOf({ application: true, owner: true }).owner, true);
  assert.strictEqual(
    workerOf({ application: true, owner: false }).owner,
    false,
  );
  assert.strictEqual(workerOf({ application: true }).owner, false);
  assert.strictEqual(workerOf(null).owner, false);
  assert.strictEqual(typeof workerOf(null).id, 'string');
});

test('services - worker.server is true where a server serves', () => {
  prepare();
  application.console = console;
  application.resources = {};
  const kind = application.kind;
  try {
    const server = { application: true };
    assert.strictEqual(workerOf(server).server, true);
    assert.strictEqual(workerOf({ ...server, owner: true }).server, true);
    assert.strictEqual(workerOf({ application: false }).server, false);
    assert.strictEqual(workerOf(null).server, false);
    application.kind = 'worker';
    assert.strictEqual(workerOf(server).server, false);
    assert.strictEqual(workerOf(null).server, false);
    application.kind = 'balancer';
    assert.strictEqual(workerOf(server).server, false);
  } finally {
    application.kind = kind;
  }
});

const collect = async () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  for (let i = 0; i < 5; i++) {
    gc();
    await delay(5);
  }
};

test('calls - a signal listener left by a handler does not leak', async () => {
  const calls = new Calls();
  const refs = [];
  const leaving = async (args, context) => {
    refs.push(new WeakRef(context.signal));
    context.signal.addEventListener('abort', () => refs.length, {
      once: true,
    });
  };
  const COUNT = 300;
  const runOne = async () => {
    const parent = new AbortController();
    const context = { signal: parent.signal };
    await calls.run(context, 0, () => leaving({}, context));
  };
  for (let i = 0; i < COUNT; i++) await runOne();
  await delay(10);
  await collect();
  const alive = refs.filter((ref) => ref.deref() !== undefined).length;
  assert.strictEqual(alive, 0, `${alive} of ${COUNT} signals are alive`);
  assert.strictEqual(calls.size, 0);
});

test('calls - close aborts every running call with 503', async () => {
  const calls = new Calls();
  const reasons = [];
  const waiting = async (args, context) => {
    reasons.push(await aborted(context.signal));
  };
  const running = [];
  for (let i = 0; i < 3; i++) {
    const context = {};
    running.push(calls.run(context, 0, () => waiting({}, context)));
  }
  await calls.close();
  await Promise.all(running);
  assert.strictEqual(reasons.length, 3);
  for (const reason of reasons) assert.strictEqual(reason.code, 503);
  await assert.rejects(
    calls.run({}, 0, async () => 0),
    { code: 503 },
  );
});
