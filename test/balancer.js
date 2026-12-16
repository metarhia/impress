'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { request } = require('./helpers/app.js');
const { quiet } = require('./helpers/host.js');
const { Balancer } = require('../lib/balancer.js');

const makeOptions = (port = 0) => ({
  cors: {},
  protocol: 'http',
  ports: [8001],
  port,
  host: '127.0.0.1',
  timeouts: { bind: 100 },
  retry: 3,
});

test('lib/balancer - should create balancer with http server', () => {
  const balancer = new Balancer({ console: quiet }, makeOptions());
  assert.ok(balancer.httpServer instanceof http.Server);
  assert.strictEqual(balancer.httpServer.listening, false);
});

test('lib/balancer - should listen on available port and close', async () => {
  const balancer = new Balancer({ console: quiet }, makeOptions(0));
  await balancer.listen();
  assert.strictEqual(balancer.httpServer.listening, true);
  await balancer.close();
  assert.strictEqual(balancer.httpServer.listening, false);
});

test('lib/balancer - close should be no-op when not listening', async () => {
  const balancer = new Balancer({ console: quiet }, makeOptions());
  await assert.doesNotReject(() => balancer.close());
});

const readHttp = (port, method, host, route) => {
  const headers = { Host: host, Connection: 'close' };
  return request(port, { method, path: route, headers });
};

test('lib/balancer - https redirect answers 301 without a body', async () => {
  const options = makeOptions(0);
  options.redirect = 'https';
  const balancer = new Balancer({ console: quiet }, options);
  await balancer.listen();
  try {
    const address = balancer.httpServer.address();
    const port = typeof address === 'object' ? address.port : 0;
    const posted = await readHttp(port, 'POST', 'xxii.chat:444', '/room');
    assert.strictEqual(posted.status, 301);
    assert.strictEqual(posted.location, 'https://xxii.chat:444/room');
    assert.strictEqual(posted.text, '');
    const got = await readHttp(port, 'GET', 'xxii.chat', '/room?x=1');
    assert.strictEqual(got.status, 301);
    assert.strictEqual(got.location, 'https://xxii.chat/room?x=1');
    assert.strictEqual(got.text, '');
  } finally {
    await balancer.close();
  }
});

const NON_EADDRINUSE = 'lib/balancer - listen rejects on non-EADDRINUSE error';
test(NON_EADDRINUSE, async () => {
  const balancer = new Balancer({ console: quiet }, makeOptions());
  balancer.httpServer.listen = () => {
    process.nextTick(() => {
      const error = new Error('EACCES');
      error.code = 'EACCES';
      balancer.httpServer.emit('error', error);
    });
    return balancer.httpServer;
  };
  await assert.rejects(() => balancer.listen(), { code: 'EACCES' });
});
