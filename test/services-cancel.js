'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { Metacom } = require('metacom');
const {
  sleep,
  result,
  requestStop,
  withApp,
} = require('./helpers/services-harness.js');

const untilState = async (port, check) => {
  const limit = Date.now() + 3000;
  let state = null;
  while (Date.now() < limit) {
    state = (await result(port, 'svc/state')).result;
    if (check(state)) return state;
    await sleep(25);
  }
  return state;
};

const connect = async (port) => {
  const metacom = await Metacom.connect(`ws://127.0.0.1:${port}/api`);
  await metacom.load('svc');
  return metacom;
};

test('shutdown sends the final plain WebSocket reply', async () => {
  const config = { 'services.js': '({ grace: 0, timeout: 10000 });' };
  await withApp(async (port, app) => {
    const metacom = await connect(port);
    try {
      const reply = metacom.api.svc.long({ ms: 20000 }, { timeout: 5000 });
      const state = await untilState(port, (item) => item.started.length > 0);
      assert.deepStrictEqual(state.started, [20000]);
      requestStop(app.child);
      assert.deepStrictEqual(await reply, { aborted: 503 });
      assert.strictEqual(await app.state.exited, 0, app.state.output);
    } finally {
      metacom.close();
    }
  }, config);
});

test('services cancel - a cancel packet aborts the handler', async () => {
  await withApp(async (port) => {
    const metacom = await connect(port);
    try {
      const controller = new AbortController();
      const options = { signal: controller.signal, timeout: 0 };
      const call = metacom.api.svc.long({ ms: 20000 }, options);
      await untilState(port, (state) => state.started.length > 0);
      controller.abort();
      await assert.rejects(call);
      const state = await untilState(port, (item) => item.aborted.length > 0);
      assert.deepStrictEqual(state.aborted, ['ECANCELED']);
    } finally {
      metacom.close();
    }
  });
});

test('services cancel - closing the connection aborts', async () => {
  await withApp(async (port) => {
    const metacom = await connect(port);
    const controller = new AbortController();
    const options = { signal: controller.signal, timeout: 0 };
    const call = metacom.api.svc.long({ ms: 20000 }, options);
    call.catch(() => undefined);
    await untilState(port, (state) => state.started.length > 0);
    metacom.close();
    const state = await untilState(port, (item) => item.aborted.length > 0);
    assert.deepStrictEqual(state.aborted, ['ECONNRESET']);
  });
});

test('services cancel - an aborted HTTP request aborts', async () => {
  await withApp(async (port) => {
    const options = {
      hostname: '127.0.0.1',
      port,
      path: '/api/svc/long',
      method: 'POST',
    };
    const req = http.request(options);
    req.on('error', () => undefined);
    req.end(JSON.stringify({ ms: 20000 }));
    await untilState(port, (state) => state.started.length > 0);
    req.destroy();
    const state = await untilState(port, (item) => item.aborted.length > 0);
    assert.deepStrictEqual(state.aborted, ['ECONNRESET']);
  });
});
