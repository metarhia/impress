'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const http = require('node:http');
const { once } = require('node:events');
const { text } = require('node:stream/consumers');

const { createHost } = require('./helpers/host.js');
const { Code } = require('../lib/code.js');
const { prepare } = require('../lib/bus.js');

const root = process.cwd();

const application = createHost({ console, starts: [] });

test('lib/bus - should load bus correctly', async () => {
  const bus = new Code('bus', application);
  assert.strictEqual(bus.name, 'bus');
  assert.strictEqual(bus.path, path.join(root, 'test/bus'));
  assert.strictEqual(typeof bus.application, 'object');
  assert.deepStrictEqual(bus.tree, {});

  await bus.load();
  const expected = ['fakerapi', 'math', 'worldTime'];
  assert.deepStrictEqual(Object.keys(bus.tree), expected);
  assert.strictEqual(bus.tree.math.parent, bus.tree);
  assert.strictEqual(typeof bus.tree.math, 'object');
  assert.strictEqual(typeof bus.tree.math.eval, 'function');
  const evalType = bus.tree.math.eval.constructor.name;
  assert.strictEqual(evalType, 'AsyncFunction');
  assert.strictEqual(typeof bus.tree.math['.service'], 'function');
  const mathUrl = bus.tree.math['.service'].url;
  assert.strictEqual(mathUrl, 'https://api.mathjs.org');
});

// A service that answers each request with what it received
const withService = async (run) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await text(req);
    const { method, url } = req;
    requests.push({ method, url, body, type: req.headers['content-type'] });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const define = (unit) => {
    const method = prepare(unit, { schemas: null });
    method.parent = { '.service': { url } };
    return method;
  };
  try {
    await run(define, requests);
  } finally {
    server.close();
  }
};

test('lib/bus - GET sends no body and encodes each segment', async () => {
  await withService(async (define, requests) => {
    const zone = define({ method: { get: 'zone', path: ['area', 'city'] } });
    const segments = [
      [{ area: 'Europe', city: 'Kyiv' }, '/zone/Europe/Kyiv'],
      [{ area: 'Europe/Kyiv', city: 'x' }, '/zone/Europe%2FKyiv/x'],
      [{ area: 'a b', city: '?q=1#f' }, '/zone/a%20b/%3Fq%3D1%23f'],
      [{ area: 0, city: false }, '/zone/0/false'],
      [{ area: '...', city: '.a' }, '/zone/.../.a'],
    ];
    for (const [args, url] of segments) {
      assert.deepStrictEqual(await zone(args), { ok: true });
      const { method, url: sent, body } = requests.at(-1);
      const expected = { method: 'GET', url, body: '' };
      assert.deepStrictEqual({ method, url: sent, body }, expected);
    }
  });
});

test('lib/bus - a path argument can not be empty or go up', async () => {
  await withService(async (define, requests) => {
    const zone = define({ method: { get: 'zone', path: ['area'] } });
    for (const area of ['..', '.', '', null, undefined]) {
      const error = await zone({ area });
      assert.strictEqual(error.message, 'Invalid path argument: area');
    }
    assert.strictEqual(requests.length, 0);
  });
});

test('lib/bus - query keeps 0 and false and skips missing values', async () => {
  await withService(async (define, requests) => {
    const params = { size: '?number', flag: '?boolean', name: '?string' };
    const query = { prefix: '_', params };
    const list = define({ method: { get: 'list' }, query });
    await list({ size: 0, flag: false });
    assert.strictEqual(requests.at(-1).url, '/list?_size=0&_flag=false');
    await list({ name: '' });
    assert.strictEqual(requests.at(-1).url, '/list?_name=');
    await list({ size: null });
    assert.strictEqual(requests.at(-1).url, '/list');
  });
});

test('lib/bus - POST sends only the fields of body', async () => {
  await withService(async (define, requests) => {
    const evaluate = define({ method: { post: 'v4', body: ['expr'] } });
    await evaluate({ expr: '2+2', secret: 'x' });
    const sent = requests.at(-1);
    assert.strictEqual(sent.method, 'POST');
    assert.deepStrictEqual(JSON.parse(sent.body), { expr: '2+2' });
    assert.strictEqual(sent.type, 'application/json');
    const ping = define({ method: { post: 'ping' } });
    await ping({ secret: 'x' });
    assert.strictEqual(requests.at(-1).body, '');
  });
});
