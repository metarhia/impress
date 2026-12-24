'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const http2 = require('node:http2');
const net = require('node:net');
const { once } = require('node:events');

const { request } = require('./helpers/app.js');
const { Balancer } = require('../lib/balancer.js');

const makeOptions = (fields = {}) => ({
  cors: {},
  protocol: 'https',
  ports: [8001, 8002],
  ...fields,
});

// The Listener of Metacom passes the connections of a port to httpServer
const listen = async (balancer) => {
  const server = balancer.httpServer;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};

const close = (balancer) =>
  new Promise((resolve) => {
    balancer.httpServer.close(resolve);
    balancer.httpServer.closeAllConnections();
  });

const withBalancer = async (fields, check) => {
  const balancer = new Balancer(makeOptions(fields));
  const port = await listen(balancer);
  try {
    await check(port);
  } finally {
    await close(balancer);
  }
};

const readHttp = (port, method, host, route) => {
  const headers = { Host: host, Connection: 'close' };
  return request(port, { method, path: route, headers });
};

// HTTP/1.0 allows a request without Host, Node.js clients always send it
const readRaw = (port, head) =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString()));
    socket.on('error', reject);
    socket.end(head);
  });

// Over HTTP/2 the Listener emits each request on httpServer
const readH2 = async (balancer, headers) => {
  const server = http2.createServer((req, res) => {
    balancer.httpServer.emit('request', req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const session = http2.connect(`http://127.0.0.1:${port}`);
  try {
    const stream = session.request(headers);
    stream.end();
    const [answer] = await once(stream, 'response');
    stream.resume();
    await once(stream, 'end');
    return answer;
  } finally {
    session.close();
    server.close();
  }
};

test('lib/balancer - creates an http server that does not listen', () => {
  const balancer = new Balancer(makeOptions());
  assert.ok(balancer.httpServer instanceof http.Server);
  assert.strictEqual(balancer.httpServer.listening, false);
});

const HTTPS = { redirect: 'https', ports: [443] };

test('lib/balancer - https redirect answers 301 without a body', async () => {
  await withBalancer(HTTPS, async (port) => {
    const posted = await readHttp(port, 'POST', 'xxii.chat:80', '/room');
    assert.strictEqual(posted.status, 301);
    assert.strictEqual(posted.location, 'https://xxii.chat/room');
    assert.strictEqual(posted.text, '');
    const got = await readHttp(port, 'GET', 'xxii.chat', '/room?x=1');
    assert.strictEqual(got.status, 301);
    assert.strictEqual(got.location, 'https://xxii.chat/room?x=1');
    assert.strictEqual(got.text, '');
    const options = await readHttp(port, 'OPTIONS', 'xxii.chat', '/room');
    assert.strictEqual(options.status, 301);
  });
});

test('lib/balancer - a redirect leads to the port of https', async () => {
  const secure = { redirect: 'https', ports: [8443] };
  await withBalancer(secure, async (port) => {
    const moved = await readHttp(port, 'GET', 'xxii.chat:8080', '/room');
    assert.strictEqual(moved.status, 301);
    assert.strictEqual(moved.location, 'https://xxii.chat:8443/room');
  });
});

test('lib/balancer - an IPv6 host keeps its address', async () => {
  await withBalancer({}, async (port) => {
    const got = await readHttp(port, 'GET', '[::1]:8000', '/a');
    assert.strictEqual(got.status, 302);
    assert.match(got.location, /^https:\/\/\[::1\]:800[12]\/a$/);
    const broken = await readHttp(port, 'GET', '[::1:8000', '/a');
    assert.strictEqual(broken.status, 400);
    assert.strictEqual(broken.location, '');
  });
  await withBalancer({ redirect: 'https', ports: [8443] }, async (port) => {
    const moved = await readHttp(port, 'GET', '[2001:db8::1]', '/room');
    assert.strictEqual(moved.location, 'https://[2001:db8::1]:8443/room');
  });
  await withBalancer(HTTPS, async (port) => {
    const moved = await readHttp(port, 'GET', '[::1]:8080', '/room');
    assert.strictEqual(moved.location, 'https://[::1]/room');
  });
});

const WRONG_HOSTS = [
  'other.example/path',
  'name@other.example',
  'other.example?',
  'other.example#',
  'other\\example',
  'a b',
  '-',
  'a..b',
  '.',
  '[::1%eth0]',
  '[other.example]',
  `${'a'.repeat(64)}.example`,
  `${'a.'.repeat(127)}example`,
];

test('lib/balancer - a wrong host name is answered 400', async () => {
  for (const fields of [HTTPS, {}]) {
    await withBalancer(fields, async (port) => {
      for (const host of WRONG_HOSTS) {
        const got = await readHttp(port, 'GET', host, '/a');
        assert.strictEqual(got.status, 400, host);
        assert.strictEqual(got.location, '', host);
      }
      for (const host of ['a_b', 'xn--e1afmkfd.example.', '192.0.2.1']) {
        const got = await readHttp(port, 'GET', host, '/a');
        assert.ok(got.location.startsWith(`https://${host}`), host);
      }
    });
  }
});

test('lib/balancer - every request obeys the domains', async () => {
  const domains = ['xxii.chat', '*.xxii.chat', '::1'];
  await withBalancer({ ...HTTPS, domains }, async (port) => {
    for (const host of ['XXII.chat', 'eu.xxii.chat:80', '[::1]:80']) {
      const got = await readHttp(port, 'GET', host, '/a');
      assert.strictEqual(got.status, 301, host);
    }
    for (const host of ['other.example', 'xxii.chat.other.example']) {
      const got = await readHttp(port, 'GET', host, '/a');
      assert.strictEqual(got.status, 421, host);
      assert.strictEqual(got.location, '');
    }
  });
});

test('lib/balancer - a target that is not a path is the root', async () => {
  await withBalancer(HTTPS, async (port) => {
    const get = (route) => readHttp(port, 'GET', 'xxii.chat', route);
    const absolute = await get('http://other.example/a');
    assert.strictEqual(absolute.location, 'https://xxii.chat/');
  });
});

test('lib/balancer - balance sends safe and other methods apart', async () => {
  await withBalancer({}, async (port) => {
    const got = await readHttp(port, 'GET', 'api.example:80', '/a?b=1');
    assert.strictEqual(got.status, 302);
    assert.match(got.location, /^https:\/\/api\.example:800[12]\/a\?b=1$/);
    const posted = await readHttp(port, 'POST', 'api.example', '/a');
    assert.strictEqual(posted.status, 307);
    assert.match(posted.location, /^https:\/\/api\.example:800[12]\/a$/);
    const options = await readHttp(port, 'OPTIONS', 'api.example', '/a');
    assert.strictEqual(options.status, 200);
    assert.strictEqual(options.location, '');
  });
});

test('lib/balancer - a request without a host is answered 400', async () => {
  for (const redirect of [undefined, 'https']) {
    await withBalancer({ redirect }, async (port) => {
      const head = 'GET /room HTTP/1.0\r\n\r\n';
      const answer = await readRaw(port, head);
      assert.match(answer, /^HTTP\/1\.1 400 /);
      assert.doesNotMatch(answer, /Location/i);
    });
  }
});

test('lib/balancer - HTTP/2 requests are named by :authority', async () => {
  const redirect = new Balancer(makeOptions(HTTPS));
  const headers = { ':path': '/room?x=1', ':authority': 'xxii.chat:80' };
  const moved = await readH2(redirect, headers);
  assert.strictEqual(moved[':status'], 301);
  assert.strictEqual(moved.location, 'https://xxii.chat/room?x=1');
  const balance = new Balancer(makeOptions());
  const post = { ...headers, ':method': 'POST' };
  const sent = await readH2(balance, post);
  assert.strictEqual(sent[':status'], 307);
  const location = /^https:\/\/xxii\.chat:800[12]\/room\?x=1$/;
  assert.match(sent.location, location);
});
