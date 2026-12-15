'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { Metacom } = require('metacom');
const { toSection } = require('./helpers/section.js');
const { sleep, result, withApp } = require('./helpers/services-harness.js');

const BIG = { concurrency: 8, size: 8, timeout: 500 };

const servicesFile = (limits) => ({
  'services.js': toSection({ grace: 1200, queue: BIG, ...limits }),
});

const connect = async (port) => {
  const url = `ws://127.0.0.1:${port}/api`;
  const metacom = await Metacom.connect(url);
  await metacom.load('svc', 'who');
  return metacom;
};

const untilStarted = async (port, count) => {
  const limit = Date.now() + 3000;
  let state = null;
  while (Date.now() < limit) {
    state = (await result(port, 'svc/state')).result;
    if (state.started.length >= count) return state;
    await sleep(25);
  }
  throw new Error(`only ${state.started.length} calls started`);
};

// Opens a call the server keeps until the caller cancels it
const hold = (metacom, controller) => {
  const options = { signal: controller.signal, timeout: 0 };
  const call = metacom.api.svc.long({ ms: 60000 }, options);
  call.catch(() => undefined);
  return call;
};

const SCOPES = [
  ['method', { units: { svc: { methods: { long: { client: 2 } } } } }, false],
  ['unit', { units: { svc: { client: 2 } } }, true],
  ['application', { client: 2 }, true],
];

for (const [scope, limits, coversEcho] of SCOPES) {
  test(`clients app - the ${scope} limit refuses a third call`, async () => {
    const extra = servicesFile(limits);
    await withApp(async (port) => {
      const a = await connect(port);
      const b = await connect(port);
      const controllers = [new AbortController(), new AbortController()];
      try {
        hold(a, controllers[0]);
        hold(a, controllers[1]);
        await untilStarted(port, 2);
        const third = a.api.svc.long({ ms: 10 }, { timeout: 1000 });
        await assert.rejects(third, { code: 429 });
        const echo = a.api.svc.echo({ text: 'a' });
        if (coversEcho) await assert.rejects(echo, { code: 429 });
        else assert.strictEqual(await echo, 'a');
        // another client is not affected by the first one's limit
        assert.strictEqual(await b.api.svc.echo({ text: 'b' }), 'b');
        const fresh = new AbortController();
        hold(b, fresh);
        await untilStarted(port, 3);
        fresh.abort();
      } finally {
        for (const controller of controllers) controller.abort();
        a.close();
        b.close();
      }
    }, extra);
  });
}

test('clients app - a cancel frees the slot for the same client', async () => {
  const limits = { units: { svc: { methods: { long: { client: 1 } } } } };
  await withApp(async (port) => {
    const a = await connect(port);
    try {
      const controller = new AbortController();
      hold(a, controller);
      await untilStarted(port, 1);
      await assert.rejects(a.api.svc.long({ ms: 10 }), { code: 429 });
      controller.abort();
      const options = { timeout: 5000 };
      for (let i = 0; i < 40; i++) {
        await sleep(25);
        const attempt = await a.api.svc.long({ ms: 10 }, options).then(
          (value) => value,
          (error) => error,
        );
        if (attempt === 'done') return;
        assert.strictEqual(attempt.code, 429);
      }
      assert.fail('the slot was not freed after the cancel');
    } finally {
      a.close();
    }
  }, servicesFile(limits));
});

test('a 408 retains the client slot while the handler runs', async () => {
  const limits = { units: { svc: { methods: { ignore: { client: 1 } } } } };
  await withApp(async (port) => {
    const a = await connect(port);
    try {
      await assert.rejects(a.api.svc.ignore({ ms: 1500 }), { code: 408 });
      await assert.rejects(a.api.svc.ignore({ ms: 1 }), { code: 429 });
      const state = (await result(port, 'svc/state')).result;
      assert.strictEqual(state.ignoring, 1);
    } finally {
      a.close();
    }
  }, servicesFile(limits));
});
