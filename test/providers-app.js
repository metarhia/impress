'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const { once } = require('node:events');
const fsp = require('node:fs/promises');
const path = require('node:path');

const app = require('./helpers/app.js');
const { toSection, publicMethod } = require('./helpers/section.js');
const { call } = require('./helpers/services-harness.js');

const NAME = 'fixture-relay';
const LIMIT_MS = 10000;

// Each call is written down with the group that got it and whether its port
// was open. The text crash in a datagram ends the thread
const PROVIDER = `
  const fs = require('node:fs');
  const path = require('node:path');
  const net = require('node:net');

  const write = (line) => {
    const file = path.join(process.cwd(), 'calls.txt');
    fs.appendFileSync(file, JSON.stringify(line) + '\\n');
  };

  const isOpen = (port) => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('connect', () => socket.destroy(resolve(true)));
    socket.on('error', () => resolve(false));
  });

  const start = async ({ ports, startMs = 0 }, { thread: { group } }) => {
    await new Promise((resolve) => setTimeout(resolve, startMs));
    return {
      connection: () => {},
      datagram: (data) => {
        if (data.includes('crash')) process.exit(3);
      },
      stop: () => {},
      revoke: async (list) => {
        if (!Array.isArray(list)) throw new TypeError('Expected a list');
        const open = await isOpen(ports[group]);
        write({ group, open, list });
      },
    };
  };

  module.exports = { start };
`;

const FILES = {
  [`node_modules/${NAME}/package.json`]: JSON.stringify({
    main: 'index.js',
    metarhia: { protocols: ['stun.turn'] },
  }),
  [`node_modules/${NAME}/index.js`]: PROVIDER,
  'api/relay/tell.js': publicMethod(`
    const show = ({ message, code }) => ({ message, code });
    return application.callProviders(args).then(() => 'done', show);
  `),
};

const readCalls = async (dir) => {
  const file = path.join(dir, 'calls.txt');
  const text = await fsp.readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const tell = async (port, method, args, name = NAME) => {
  const reply = await call(port, 'relay/tell', { name, method, args });
  return JSON.parse(reply.text).result;
};

const sendCrash = async (port) => {
  const socket = dgram.createSocket('udp4');
  // The Listener passes what looks like STUN
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(0x0001, 0);
  packet.writeUInt32BE(0x2112a442, 4);
  packet.write('crash', 8);
  socket.send(packet, port, '127.0.0.1', () => socket.close());
  await once(socket, 'close');
};

const relayGroup = (port) => ({
  host: '127.0.0.1',
  ports: [port],
  transports: ['tcp', 'udp'],
  protocols: ['stun.turn'],
});

const PACKAGE = { dependencies: { [NAME]: '1.0.0' } };

const byGroup = (a, b) => (a.group < b.group ? -1 : 1);

test('providers app - every relay gets a call and keeps the last', async () => {
  const port = await app.reservePort();
  const one = await app.reservePort();
  const two = await app.reservePort();
  const files = {
    ...FILES,
    'config/server.js': toSection({
      ...app.httpGroup(port),
      one: relayGroup(one),
      two: relayGroup(two),
    }),
    [`config/${NAME}.js`]: toSection({ ports: { one, two } }),
  };
  const dir = await app.writeApp(files, PACKAGE);
  await app.useApp(dir, async ({ state }) => {
    const first = [{ peer: 'a', time: 1 }];
    const second = [{ peer: 'b', time: 2 }];
    assert.strictEqual(await tell(port, 'revoke', first), 'done');
    const told = await readCalls(dir);
    assert.deepStrictEqual(told.toSorted(byGroup), [
      { group: 'one', open: true, list: first },
      { group: 'two', open: true, list: first },
    ]);
    assert.strictEqual(await tell(port, 'revoke', second), 'done');
    assert.deepStrictEqual(await tell(port, 'revoke', { peer: 'c' }), {
      message: `Provider "${NAME}" refused "revoke": Expected a list`,
      code: 'EPROVIDER',
    });
    assert.deepStrictEqual(await tell(port, 'stop'), {
      message: `Provider "${NAME}" has no method "stop" to call`,
      code: 'EPROVIDER',
    });
    assert.deepStrictEqual(await tell(port, 'revoke', first, 'other'), {
      message: 'No protocol provider "other" in package.json',
      code: 'EPROVIDER',
    });
    // A thread started again has the last good list before its port opens
    await sendCrash(one);
    const isRepeated = async () => (await readCalls(dir)).length === 5;
    assert.ok(await app.until(isRepeated, LIMIT_MS), state.output);
    const last = (await readCalls(dir)).at(-1);
    assert.deepStrictEqual(last, { group: 'one', open: false, list: second });
  });
});

test('providers app - an unknown method never stops a restart', async () => {
  const port = await app.reservePort();
  const one = await app.reservePort();
  const server = { ...app.httpGroup(port), one: relayGroup(one) };
  const files = {
    ...FILES,
    'config/server.js': toSection(server),
    [`config/${NAME}.js`]: toSection({ ports: { one } }),
  };
  const dir = await app.writeApp(files, PACKAGE);
  await app.useApp(dir, async ({ state }) => {
    const list = [{ peer: 'a', time: 1 }];
    assert.strictEqual(await tell(port, 'revoke', list), 'done');
    await sendCrash(one);
    const hasEnded = () => state.output.includes('ended with code 3');
    assert.ok(await app.until(hasEnded, LIMIT_MS), state.output);
    // No thread of the provider runs now
    assert.deepStrictEqual(await tell(port, 'revok', list), {
      message: `Provider "${NAME}" has no method "revok" to call`,
      code: 'EPROVIDER',
    });
    const isRepeated = async () => (await readCalls(dir)).length === 2;
    assert.ok(await app.until(isRepeated, LIMIT_MS), state.output);
    const isServed = async () => {
      await tell(port, 'revoke', list);
      return (await readCalls(dir)).at(-1).open;
    };
    assert.ok(await app.until(isServed, LIMIT_MS), state.output);
    assert.strictEqual(state.output.split('ended with code').length, 2);
  });
});

test('providers app - an unchecked method fails the start', async () => {
  const one = await app.reservePort();
  const port = await app.reservePort();
  const server = { ...app.httpGroup(port), one: relayGroup(one) };
  const files = {
    ...FILES,
    'config/server.js': toSection(server),
    [`config/${NAME}.js`]: toSection({ ports: { one }, startMs: 2000 }),
    'lib/relay/start.js': `async () => {
      await application.callProviders({ name: '${NAME}', method: 'revok' });
      console.info('Accepted');
    };`,
  };
  const dir = await app.writeApp(files, PACKAGE);
  const { code, output } = await app.runToExit(dir, LIMIT_MS);
  assert.strictEqual(code, 1, output);
  assert.ok(output.includes('Accepted'), output);
  const reason = `Provider "${NAME}" has no method "revok" to call`;
  assert.ok(output.includes(reason), output);
  assert.ok(!output.includes('App started'), output);
});
