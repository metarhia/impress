'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { Metacom } = require('metacom');
const {
  untilState,
  withApp,
  withClient,
} = require('./helpers/services-harness.js');

const connect = async (port) => {
  const metacom = await Metacom.connect(`ws://127.0.0.1:${port}/api`);
  await metacom.load('svc');
  return metacom;
};

test('services cancel - a cancel packet aborts the handler', async () => {
  await withApp(async (port) => {
    await withClient(connect(port), async (metacom) => {
      const controller = new AbortController();
      const options = { signal: controller.signal, timeout: 0 };
      const call = metacom.api.svc.long({ ms: 20000 }, options);
      await untilState(port, (state) => state.started.length > 0);
      controller.abort();
      await assert.rejects(call);
      const state = await untilState(port, (item) => item.aborted.length > 0);
      assert.deepStrictEqual(state.aborted, ['ECANCELED']);
    });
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
