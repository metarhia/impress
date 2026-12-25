'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { MessageChannel } = require('node:worker_threads');

const { MetacomPeer } = require('metacom');
const { delay } = require('metautil');
const lib = require('../lib/providers.js');
const { packArgs, listMethods, serveCalls, ProviderCalls } = lib;

const NAME = 'relay';
const LIST = [{ peer: 'a', time: 1 }];
const NEXT = [...LIST, { peer: 'b', time: 2 }];

// The application, its threads are numbers here
const createCalls = (t) => {
  const links = new Map();
  const methods = new Map();
  const calls = new ProviderCalls([NAME], links);
  const send = (args, method = 'revoke') =>
    calls.call({ name: NAME, method, args: packArgs(args) });
  const join = (worker) =>
    calls.join(worker, { name: NAME, methods: methods.get(worker) });
  // A thread with a handler. Its ends of the link close with the test
  const connect = async (worker, handler) => {
    const { port1, port2 } = new MessageChannel();
    const main = new MetacomPeer({ port: port1 });
    const thread = new MetacomPeer({ port: port2 });
    const call = serveCalls(new Map([[NAME, handler]]));
    thread.register('provider', { call });
    methods.set(worker, listMethods(handler));
    main.once('close', () => {
      links.delete(worker);
      calls.remove(worker);
    });
    await main.open();
    await thread.open();
    links.set(worker, main);
    t.after(() => thread.close());
    return thread;
  };
  return { calls, send, connect, join };
};

const createHandler = (revoke) => {
  const got = [];
  const handler = {
    revoke: async (list) => {
      if (revoke) await revoke(list);
      got.push(list);
    },
    connection() {},
    datagram() {},
    stop() {},
    label: 'text',
  };
  return { got, handler };
};

test('lib/providers - a call reaches every thread that runs', async (t) => {
  const { send, connect, join } = createCalls(t);
  // Nothing runs yet, the value waits for the first thread
  await send(LIST);
  const first = createHandler();
  const second = createHandler();
  await connect(1, first.handler);
  await connect(2, second.handler);
  await join(1);
  assert.deepStrictEqual(first.got, [LIST]);
  assert.deepStrictEqual(second.got, []);
  await join(2);
  await send(NEXT);
  // The last value only, it replaces the one before it
  const third = createHandler();
  await connect(3, third.handler);
  await join(3);
  assert.deepStrictEqual(first.got, [LIST, NEXT]);
  assert.deepStrictEqual(second.got, [LIST, NEXT]);
  assert.deepStrictEqual(third.got, [NEXT]);
});

test('lib/providers - a refused value is not kept', async (t) => {
  const { send, connect, join } = createCalls(t);
  const strict = createHandler((list) => {
    if (list.length > 1) throw new TypeError('peer must be known');
  });
  await connect(1, strict.handler);
  await join(1);
  await send(LIST);
  await assert.rejects(send(NEXT), {
    code: 'EPROVIDER',
    message: 'Provider "relay" refused "revoke": peer must be known',
  });
  const next = createHandler();
  await connect(2, next.handler);
  await join(2);
  assert.deepStrictEqual(next.got, [LIST]);
});

test('lib/providers - a refused kept value stops the join', async (t) => {
  const { send, connect, join } = createCalls(t);
  await send(LIST);
  const broken = createHandler(() => {
    throw new Error('Not now');
  });
  await connect(1, broken.handler);
  await assert.rejects(join(1), /refused "revoke": Not now/);
  await send(NEXT);
  assert.deepStrictEqual(broken.got, []);
});

test('lib/providers - calls and joins keep their order', async (t) => {
  const { send, connect, join } = createCalls(t);
  const hold = Promise.withResolvers();
  const slow = createHandler(() => hold.promise);
  const next = createHandler();
  await connect(1, slow.handler);
  await connect(2, next.handler);
  await join(1);
  const first = send(LIST);
  const joined = join(2);
  const second = send(NEXT);
  hold.resolve();
  await Promise.all([first, joined, second]);
  assert.deepStrictEqual(slow.got, [LIST, NEXT]);
  assert.deepStrictEqual(next.got, [LIST, NEXT]);
});

test('lib/providers - a blocked thread delays no other', async (t) => {
  const { send, connect, join } = createCalls(t);
  const hold = Promise.withResolvers();
  const slow = createHandler(() => hold.promise);
  const quick = createHandler();
  const late = createHandler();
  await connect(1, slow.handler);
  await connect(2, quick.handler);
  await connect(3, late.handler);
  await join(1);
  await join(2);
  const calls = [send(LIST), send(NEXT)];
  // It starts while both calls wait for the first thread
  await join(3);
  assert.deepStrictEqual(late.got, [LIST, NEXT]);
  assert.deepStrictEqual(quick.got, [LIST, NEXT]);
  assert.deepStrictEqual(slow.got, []);
  hold.resolve();
  await Promise.all(calls);
  assert.deepStrictEqual(slow.got, [LIST, NEXT]);
});

const REFUSER = 'lib/providers - what another thread refuses ends no start';
test(REFUSER, async (t) => {
  const { send, connect, join } = createCalls(t);
  const hold = Promise.withResolvers();
  const refuse = (list) => {
    if (list.length > 1) throw new Error('Too long');
  };
  const slow = createHandler(async (list) => {
    await hold.promise;
    refuse(list);
  });
  const next = createHandler(refuse);
  await connect(1, slow.handler);
  await connect(2, next.handler);
  await join(1);
  const first = send(LIST);
  const refused = assert.rejects(send(NEXT), /refused "revoke": Too long/);
  const joined = join(2);
  hold.resolve();
  await Promise.all([first, refused, joined]);
  await send([]);
  assert.deepStrictEqual(next.got, [LIST, []]);
});

test('lib/providers - a call that nobody can run ends one start', async (t) => {
  const { send, connect, join } = createCalls(t);
  await send(LIST);
  // No thread has told its methods yet
  await send(LIST, 'none');
  const missing = {
    code: 'EPROVIDER',
    message: 'Provider "relay" has no method "none" to call',
  };
  const relay = createHandler();
  const thread = await connect(1, relay.handler);
  await assert.rejects(join(1), missing);
  assert.deepStrictEqual(relay.got, []);
  thread.close();
  await connect(2, relay.handler);
  await join(2);
  assert.deepStrictEqual(relay.got, [LIST]);
  // Now they are known, also while no thread runs
  const { calls, ...rest } = createCalls(t);
  const other = await rest.connect(1, relay.handler);
  await rest.join(1);
  other.close();
  calls.remove(1);
  await assert.rejects(rest.send(LIST, 'none'), missing);
  await rest.send(NEXT);
  await rest.connect(2, relay.handler);
  await rest.join(2);
  assert.deepStrictEqual(relay.got, [LIST, NEXT]);
});

test('lib/providers - a thread that ends does not fail a call', async (t) => {
  const { calls, send, connect, join } = createCalls(t);
  const started = Promise.withResolvers();
  const stuck = createHandler(() => {
    started.resolve();
    return new Promise(() => {});
  });
  const good = createHandler();
  const thread = await connect(1, stuck.handler);
  await connect(2, good.handler);
  await join(1);
  await join(2);
  const call = send(LIST);
  await started.promise;
  thread.close();
  await call;
  assert.deepStrictEqual(good.got, [LIST]);
  // It gets the value when it starts again
  const again = createHandler();
  await connect(1, again.handler);
  await join(1);
  assert.deepStrictEqual(again.got, [LIST]);
  calls.clear();
  await assert.rejects(send(LIST), { code: 'EPROVIDER' });
});

test('lib/providers - an older call never replaces a newer', async (t) => {
  const { calls, send, connect, join } = createCalls(t);
  const stuck = createHandler(() => new Promise(() => {}));
  const thread = await connect(1, stuck.handler);
  await join(1);
  const older = send(LIST);
  // The thread ends, and the newer call has nobody to wait for
  calls.remove(1);
  await send(NEXT);
  thread.close();
  await older;
  const relay = createHandler();
  await connect(2, relay.handler);
  await join(2);
  assert.deepStrictEqual(relay.got, [NEXT]);
});

test('lib/providers - a thread without an answer fails the call', async (t) => {
  const { send, connect, join } = createCalls(t);
  const started = Promise.withResolvers();
  const hold = Promise.withResolvers();
  const stuck = createHandler((list) => {
    started.resolve();
    // The first call takes longer than the second
    return list.length === 1 ? hold.promise : null;
  });
  await connect(1, stuck.handler);
  await join(1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = send(LIST);
  const rejected = assert.rejects(call, { code: 'ETIMEOUT' });
  await started.promise;
  t.mock.timers.tick(10000);
  await rejected;
  t.mock.timers.reset();
  // An older call that goes on is never the last one to end
  const later = send(NEXT);
  await delay(20);
  hold.resolve();
  await later;
  assert.deepStrictEqual(stuck.got, [LIST, NEXT]);
  const next = createHandler();
  await connect(2, next.handler);
  await join(2);
  assert.deepStrictEqual(next.got, [NEXT]);
});

test('lib/providers - only own methods can be called', async (t) => {
  const { calls, send, connect, join } = createCalls(t);
  const { handler } = createHandler();
  await connect(1, handler);
  await join(1);
  const names = ['connection', 'datagram', 'stop', 'none', 'label', ''];
  for (const method of [...names, 'toString', 'constructor', '__proto__']) {
    await assert.rejects(send(LIST, method), {
      code: 'EPROVIDER',
      message: `Provider "relay" has no method "${method}" to call`,
    });
  }
  const other = { name: 'other', method: 'revoke', args: packArgs(LIST) };
  await assert.rejects(calls.call(other), {
    code: 'EPROVIDER',
    message: 'No protocol provider "other" in package.json',
  });
});

test('lib/providers - args have a limit of 32 MiB', async (t) => {
  const { send, connect, join } = createCalls(t);
  const relay = createHandler();
  await connect(1, relay.handler);
  await join(1);
  const time = Date.now();
  const list = [];
  for (let i = 0; i < 100000; i++) {
    list.push({ peer: `${i}`.padStart(128, '0'), time });
  }
  await send(list);
  assert.deepStrictEqual(relay.got[0], list);
  const large = new Uint8Array(32 * 1024 * 1024);
  assert.throws(() => packArgs(large), /the limit is 33554432/);
  assert.throws(() => packArgs(() => {}), /could not be cloned/);
});
