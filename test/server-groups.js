'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const http2 = require('node:http2');
const { once } = require('node:events');
const fsp = require('node:fs').promises;
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Connection, ServerWsTransport } = require('metacom');
const { planThreads } = require('../lib/config.js');
const app = require('./helpers/app.js');
const { readFixture, toSection } = require('./helpers/section.js');
const { plain, until, reservePort, request } = app;

const network = {
  nagle: false,
  timeouts: { bind: 2000, request: 5000 },
  queue: { concurrency: 1, size: 1, timeout: 1 },
};

const serverSource = (ports) =>
  toSection({
    api: {
      host: '127.0.0.1',
      ports,
      protocols: ['http/1.1'],
    },
  });

const writeApp = async (source, options = {}) => {
  const { dependencies, links = {}, files } = options;
  const server = { 'config/server.js': source };
  const dir = await app.writeApp({ ...server, ...files }, { dependencies });
  const modules = path.join(dir, 'node_modules');
  await fsp.mkdir(modules);
  for (const name of Object.keys(links)) {
    await fsp.symlink(links[name], path.join(modules, name));
  }
  return dir;
};

const parseListens = (output) => {
  const lines = plain(output).split('\n');
  const found = [];
  const label = 'Listen port ';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = line.indexOf(label);
    if (at < 0) continue;
    const port = Number(line.slice(at + label.length));
    const workerAt = line.indexOf('W');
    const end = line.indexOf(' ', workerAt);
    const worker = workerAt < 0 ? '' : line.slice(workerAt, end);
    found.push({ worker, port });
  }
  return found;
};

const untilListens = async (read, count) => {
  const listens = () => parseListens(read());
  await until(() => listens().length >= count, 3000);
  return listens();
};

const readResponse = (port, method, host, route) => {
  const headers = { Host: host, Connection: 'close' };
  return request(port, { method, path: route, headers, timeout: 3000 });
};

const locationPort = (location) => {
  const scheme = location.indexOf('://');
  const start = scheme === -1 ? 0 : scheme + 3;
  const slash = location.indexOf('/', start);
  const end = slash === -1 ? location.length : slash;
  const host = location.slice(start, end);
  const colon = host.lastIndexOf(':');
  if (colon === -1) return 0;
  return Number(host.slice(colon + 1));
};

const fetchStatus = async (port) =>
  (await readResponse(port, 'GET', '127.0.0.1', '/')).status;

const withApp = async (source, check, options = {}) => {
  const dir = await writeApp(source, options);
  let running = null;
  try {
    if (options.prepare) await options.prepare(dir);
    running = app.spawnApp(dir);
    await app.started(running, 20000);
    const read = () => running.state.output;
    await check(read, { ...running, dir });
  } finally {
    if (running) await app.stopApp(running, 'SIGINT');
    await app.removeApp(dir);
  }
};

test('server groups - ports entries and balance targets', () => {
  const threads = planThreads(
    {
      edge: {
        ports: [8000],
        protocols: ['http/1.1'],
        balance: 'api',
      },
      api: {
        ports: [8001, [8002, 8003]],
        protocols: ['h2', 'http/1.1'],
        tls: true,
        transports: ['tcp'],
        domains: ['api.example'],
      },
      web: {
        ports: [80],
        protocols: ['http/1.1'],
        redirect: 'https',
        domains: [],
      },
    },
    network,
  );
  assert.strictEqual(threads.length, 4);
  assert.strictEqual(threads[0].group, 'edge');
  assert.strictEqual(threads[0].application, false);
  assert.strictEqual(threads[0].balance, 'api');
  assert.strictEqual(threads[0].target.protocol, 'https');
  assert.deepStrictEqual(threads[0].target.ports, [8001, 8002, 8003]);
  assert.strictEqual(threads[0].runTests, false);
  assert.deepStrictEqual(threads[1].ports, [8001]);
  assert.deepStrictEqual(threads[2].ports, [8002, 8003]);
  assert.deepStrictEqual(threads[1].protocols, ['h2', 'http/1.1']);
  assert.deepStrictEqual(threads[1].transports, ['tcp']);
  assert.strictEqual(threads[1].tls, true);
  assert.strictEqual(threads[1].application, true);
  assert.strictEqual(threads[1].runTests, true);
  assert.strictEqual(threads[2].runTests, false);
  assert.strictEqual(threads[1].host, '0.0.0.0');
  assert.deepStrictEqual(threads[0].domains, []);
  assert.deepStrictEqual(threads[1].domains, ['api.example']);
  assert.deepStrictEqual(threads[2].domains, ['api.example']);
  assert.deepStrictEqual(threads[3].domains, []);
  assert.strictEqual(threads[3].redirect, 'https');
  assert.deepStrictEqual(threads[3].target, {
    protocol: 'https',
    ports: [8001],
  });
  assert.strictEqual(threads[3].application, false);
  assert.strictEqual(threads[3].cors, null);
});

test('server groups - a redirect group never runs the tests', () => {
  const protocols = ['http/1.1'];
  const edge = { ports: [80], protocols, redirect: 'https', application: true };
  const api = { ports: [8000], protocols };
  const threads = planThreads({ edge, api }, network);
  const runTests = threads.map((thread) => thread.runTests);
  assert.deepStrictEqual(runTests, [false, true]);
  assert.deepStrictEqual(threads[0].target, {
    protocol: 'https',
    ports: [443],
  });
});

test('server groups - one ports array is one thread', async () => {
  const first = await reservePort();
  const second = await reservePort();
  const source = serverSource([[first, second]]);
  await withApp(source, async (read) => {
    const found = await untilListens(read, 2);
    assert.strictEqual(found.length, 2, read());
    assert.strictEqual(found[0].worker, found[1].worker);
    const ports = [found[0].port, found[1].port];
    assert.ok(ports.includes(first));
    assert.ok(ports.includes(second));
    const left = await fetchStatus(first);
    const right = await fetchStatus(second);
    assert.strictEqual(typeof left, 'number');
    assert.strictEqual(typeof right, 'number');
  });
});

test('server groups - two ports entries are two threads', async () => {
  const first = await reservePort();
  const second = await reservePort();
  const source = serverSource([first, second]);
  await withApp(source, async (read) => {
    const found = await untilListens(read, 2);
    assert.strictEqual(found.length, 2, read());
    assert.notStrictEqual(found[0].worker, found[1].worker);
    const left = await fetchStatus(first);
    const right = await fetchStatus(second);
    assert.strictEqual(typeof left, 'number');
    assert.strictEqual(typeof right, 'number');
  });
});

const PROVIDER = path.join(__dirname, 'provider');
const PROVIDER_B = path.join(__dirname, 'provider-b');

const PROVIDER_SECTION = toSection({ token: 'seen' });

const linkProvider = () => ({
  dependencies: { 'fixture-provider': '1.0.0' },
  links: { 'fixture-provider': PROVIDER },
});

const linkBoth = () => ({
  dependencies: {
    'fixture-provider': '1.0.0',
    'fixture-provider-b': '1.0.0',
  },
  links: {
    'fixture-provider': PROVIDER,
    'fixture-provider-b': PROVIDER_B,
  },
});

const groupSource = (ports, protocols) =>
  toSection({
    rtc: {
      host: '127.0.0.1',
      ports,
      transports: ['tcp', 'udp'],
      protocols,
    },
  });

const rejectApp = async (source, options, includes) => {
  const dir = await writeApp(source, options);
  try {
    const running = app.spawnApp(dir);
    const code = await app.exited(running, 20000);
    const output = plain(running.state.output);
    assert.strictEqual(code, 1, output);
    assert.ok(!output.includes('App started'), output);
    for (let i = 0; i < includes.length; i++) {
      assert.ok(output.includes(includes[i]), output);
    }
    const marks = ['provider-executed', 'provider-b-executed'];
    for (let i = 0; i < marks.length; i++) {
      const file = path.join(dir, marks[i]);
      await assert.rejects(fsp.access(file));
    }
  } finally {
    await app.removeApp(dir);
  }
};

const stunPacket = (transaction = '0123456789ab') => {
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(0x0001, 0);
  packet.writeUInt32BE(0x2112a442, 4);
  packet.write(transaction, 8);
  return packet;
};

const pushTcp = (port, packet) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = () => {
      socket.destroy();
      resolve();
    };
    socket.setTimeout(1000, finish);
    socket.on('error', finish);
    socket.on('connect', () => {
      socket.write(packet, () => {
        setTimeout(finish, 200);
      });
    });
  });

const sendTcp = (port, packet) =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(packet);
      resolve(socket);
    });
    socket.once('error', reject);
  });

const sendUdp = (port, packet) =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.send(packet, port, '127.0.0.1', (error) => {
      socket.close();
      if (error) reject(error);
      else resolve();
    });
  });

const readState = async (dir, index) => {
  const name = `provider-record-${index}.json`;
  const text = await fsp.readFile(path.join(dir, name), 'utf8');
  return JSON.parse(text);
};

// The record may be absent or half written while the provider works
const waitRecord = async (dir, index, check, limitMs) => {
  const probe = async () => {
    const state = await readState(dir, index).catch(() => null);
    return state && check(state) ? state : null;
  };
  const found = await until(probe, limitMs);
  return found ?? readState(dir, index);
};

test('server groups - provider index follows thread order', () => {
  const providers = [{ name: 'fixture-provider', protocols: ['stun.turn'] }];
  const threads = planThreads(
    {
      edge: {
        ports: [8000],
        protocols: ['http/1.1'],
        balance: 'api',
      },
      api: {
        ports: [8001],
        protocols: ['http/1.1', 'stun.turn'],
      },
      rtc: {
        ports: [3478, 3479],
        protocols: ['stun.turn'],
        transports: ['udp', 'tcp'],
      },
    },
    network,
    providers,
  );
  assert.strictEqual(threads.length, 4);
  assert.deepStrictEqual(threads[0].providers, []);
  assert.strictEqual(threads[1].providers[0].index, 0);
  assert.strictEqual(threads[1].providers[0].count, 3);
  assert.deepStrictEqual(threads[1].providers[0].protocols, ['stun.turn']);
  assert.strictEqual(threads[2].providers[0].index, 1);
  assert.strictEqual(threads[3].providers[0].index, 2);
  assert.strictEqual(threads[3].providers[0].count, 3);
  assert.strictEqual(threads[3].providers[0].name, 'fixture-provider');
});

test('server groups - missing provider is rejected', async () => {
  const port = await reservePort();
  const source = groupSource([port], ['stun.nat-discovery']);
  const expected = 'No provider for protocol "stun.nat-discovery"';
  const includes = [expected, 'group "rtc"', 'application/config/server.js'];
  await rejectApp(source, linkProvider(), includes);
});

test('server groups - unknown protocol is rejected', async () => {
  const port = await reservePort();
  const source = groupSource([port], ['carrier.pigeon']);
  const includes = [
    'Unknown protocol "carrier.pigeon"',
    'group "rtc"',
    'application/config/server.js',
  ];
  await rejectApp(source, linkProvider(), includes);
});

test('server groups - two providers for one id are rejected', async () => {
  const port = await reservePort();
  const source = groupSource([port], ['stun.turn']);
  const text = 'Protocol "stun.turn" is provided by ';
  const who = '"fixture-provider" and "fixture-provider-b" in package.json';
  await rejectApp(source, linkBoth(), [`${text}${who}`]);
});

test('server groups - provider receives tcp and udp', async () => {
  const first = await reservePort();
  const second = await reservePort();
  const source = groupSource([first, second], ['stun.turn']);
  const files = { 'config/fixture-provider.js': PROVIDER_SECTION };
  const sockets = [];
  const check = async (read, running) => {
    const { dir } = running;
    const packet = stunPacket();
    const expected = packet.toString('hex');
    sockets.push(await sendTcp(first, packet));
    sockets.push(await sendTcp(second, packet));
    await sendUdp(first, packet);
    await sendUdp(second, packet);
    const isFull = (state) => state.tcp !== '' && state.udp !== '';
    const left = await waitRecord(dir, 0, isFull, 3000);
    const right = await waitRecord(dir, 1, isFull, 3000);
    assert.strictEqual(left.index, 0, JSON.stringify(left));
    assert.strictEqual(right.index, 1, JSON.stringify(right));
    assert.strictEqual(left.count, 2);
    assert.strictEqual(right.count, 2);
    assert.strictEqual(left.tcp, expected);
    assert.strictEqual(right.tcp, expected);
    assert.strictEqual(left.udp, expected);
    assert.strictEqual(right.udp, expected);
    assert.strictEqual(left.token, 'seen');
    assert.strictEqual(left.group, 'rtc');
    assert.deepStrictEqual(left.protocols, ['stun.turn']);
    for (let i = 0; i < sockets.length; i++) sockets[i].destroy();
    await app.stopApp(running, 'SIGINT');
    const stopped = await readState(dir, 0);
    const other = await readState(dir, 1);
    assert.strictEqual(stopped.stopped, true);
    assert.strictEqual(other.stopped, true);
    const places = ['api', 'domain', 'lib', 'db', 'bus'];
    for (let i = 0; i < places.length; i++) {
      await assert.rejects(fsp.access(path.join(dir, places[i])));
    }
  };
  try {
    await withApp(source, check, { ...linkProvider(), files });
  } finally {
    for (let i = 0; i < sockets.length; i++) sockets[i].destroy();
  }
});

const domainSource = (ports) =>
  toSection({
    exact: {
      host: '127.0.0.1',
      ports: [ports.exact],
      protocols: ['http/1.1'],
      domains: ['localhost'],
    },
    wild: {
      host: '127.0.0.1',
      ports: [ports.wild],
      protocols: ['http/1.1'],
      domains: ['*.example.com'],
    },
    rooted: {
      host: '127.0.0.1',
      ports: [ports.rooted],
      protocols: ['http/1.1'],
      domains: ['.example.com'],
    },
    open: {
      host: '127.0.0.1',
      ports: [ports.open],
      protocols: ['http/1.1'],
    },
    secure: {
      host: '127.0.0.1',
      ports: [ports.secure],
      protocols: ['http/1.1'],
      tls: true,
      domains: [
        'localhost',
        '*.example.com',
        'api.example.com',
        '.example.com',
      ],
    },
  });

const writeNamedCert = async (dir, folder, name) => {
  const target = path.join(dir, 'cert', folder);
  await fsp.mkdir(target, { recursive: true });
  const keyout = path.join(target, 'key.pem');
  const out = path.join(target, 'cert.pem');
  const subject = `/CN=${name}`;
  const alt = `subjectAltName=DNS:${name}`;
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyout,
      '-out',
      out,
      '-days',
      '1',
      '-nodes',
      '-subj',
      subject,
      '-addext',
      alt,
    ],
    { stdio: 'ignore' },
  );
};

const httpExchange = (port, host) =>
  readResponse(port, 'GET', host, '/hello.txt');

const served = ({ status, text }) => status === 200 && text.includes('hello');

const refused = ({ status }) => status === 421;

const isUnrecognized = (error) => {
  const code = error.code ?? '';
  const reason = error.reason ?? '';
  const message = error.message ?? '';
  const text = `${code} ${reason} ${message}`.toLowerCase();
  const normalized = text.replaceAll(' ', '_');
  return normalized.includes('unrecognized_name');
};

const peerCN = (port, servername) =>
  new Promise((resolve, reject) => {
    let timer = null;
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      servername,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });
    const settle = (error, name) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(name);
    };
    timer = setTimeout(() => {
      settle(new Error(`timeout ${servername}`), '');
    }, 3000);
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate();
      const subject = peer.subject ?? null;
      let name = '';
      if (subject) name = subject.CN ?? '';
      settle(null, name);
    });
    socket.once('error', (error) => {
      settle(error, '');
    });
  });

const expectUnrecognized = async (port, servername) => {
  let error = null;
  try {
    await peerCN(port, servername);
  } catch (failure) {
    error = failure;
  }
  assert.ok(error, servername);
  assert.strictEqual(isUnrecognized(error), true, `${servername} ${error}`);
};

const balanceSource = (ports) =>
  toSection({
    edge: {
      host: '127.0.0.1',
      ports: [ports.edge],
      protocols: ['http/1.1'],
      balance: 'api',
    },
    api: {
      host: '127.0.0.1',
      ports: [ports.left, ports.right],
      protocols: ['http/1.1'],
      tls: true,
    },
  });

const redirectSource = (port) =>
  toSection({
    web: {
      host: '127.0.0.1',
      ports: [port],
      protocols: ['http/1.1'],
      redirect: 'https',
    },
  });

test('server groups - balance chooses a port of the named group', async () => {
  const edge = await reservePort();
  const left = await reservePort();
  const right = await reservePort();
  const source = balanceSource({ edge, left, right });
  await withApp(source, async () => {
    const posted = await readResponse(edge, 'POST', '127.0.0.1', '/picked');
    assert.strictEqual(posted.status, 307, posted.location);
    for (let i = 0; i < 4; i++) {
      const result = await readResponse(edge, 'GET', '127.0.0.1', '/picked');
      assert.strictEqual(result.status, 302, result.location);
      const prefix = 'https://127.0.0.1:';
      assert.ok(result.location.startsWith(prefix), result.location);
      const chosen = locationPort(result.location);
      const inGroup = chosen === left || chosen === right;
      assert.strictEqual(inGroup, true, result.location);
      assert.ok(result.location.endsWith('/picked'), result.location);
    }
  });
});

test('server groups - https redirect answers 301', async () => {
  const port = await reservePort();
  await withApp(redirectSource(port), async () => {
    const posted = await readResponse(port, 'POST', 'xxii.chat:80', '/room');
    assert.strictEqual(posted.status, 301, posted.location);
    assert.strictEqual(posted.location, 'https://xxii.chat/room');
    assert.strictEqual(posted.text, '');
    const got = await readResponse(port, 'GET', 'xxii.chat', '/room?x=1');
    assert.strictEqual(got.status, 301, got.location);
    assert.strictEqual(got.location, 'https://xxii.chat/room?x=1');
    assert.strictEqual(got.text, '');
  });
});

test('server groups - only /api paths are left to the API', async () => {
  const port = await reservePort();
  const source = toSection({
    api: { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] },
  });
  const prepare = async (dir) => {
    const staticDir = path.join(dir, 'static');
    await fsp.mkdir(staticDir);
    await fsp.writeFile(path.join(staticDir, 'apidocs.html'), 'docs');
  };
  const check = async () => {
    const docs = await app.request(port, { path: '/apidocs.html' });
    assert.strictEqual(docs.status, 200);
    assert.strictEqual(docs.text, 'docs');
    const api = await app.request(port, { path: '/api/none' });
    assert.strictEqual(api.status, 404);
    assert.strictEqual(api.headers['content-type'], 'application/json');
  };
  await withApp(source, check, { prepare });
});

test('server groups - provider thread restarts after a crash', async () => {
  const port = await reservePort();
  const source = groupSource([port], ['stun.turn']);
  const check = async (read, { dir, child }) => {
    const before = await readState(dir, 0);
    await pushTcp(port, stunPacket('crashonce!!!'));
    const isRevived = (state) => state.started !== before.started;
    const next = await waitRecord(dir, 0, isRevived, 8000);
    const detail = `${JSON.stringify(before)} ${JSON.stringify(next)}`;
    assert.notStrictEqual(next.started, before.started, detail);
    assert.strictEqual(child.exitCode, null);
    const packet = stunPacket();
    const expected = packet.toString('hex');
    const isServed = async () => {
      await pushTcp(port, packet);
      const state = await readState(dir, 0).catch(() => null);
      return state?.started === next.started && state.tcp === expected;
    };
    const served = await until(isServed, 8000);
    assert.ok(served, JSON.stringify(await readState(dir, 0)));
    assert.strictEqual(child.exitCode, null);
  };
  await withApp(source, check, linkProvider());
});

test('server groups - domains and wildcard certificates', async () => {
  const exact = await reservePort();
  const wild = await reservePort();
  const rooted = await reservePort();
  const open = await reservePort();
  const secure = await reservePort();
  const ports = { exact, wild, rooted, open, secure };
  const prepare = async (dir) => {
    await writeNamedCert(dir, 'localhost', 'localhost');
    await writeNamedCert(dir, 'wild', '*.example.com');
    await writeNamedCert(dir, 'api', 'api.example.com');
    const staticDir = path.join(dir, 'static');
    await fsp.mkdir(staticDir);
    await fsp.writeFile(path.join(staticDir, 'hello.txt'), 'hello\n');
  };
  await withApp(
    domainSource(ports),
    async () => {
      const local = await httpExchange(exact, 'localhost');
      assert.ok(served(local), local.text);
      const folded = await httpExchange(exact, 'LocalHost.');
      assert.ok(served(folded), folded.text);
      const miss = await httpExchange(exact, 'api.localhost');
      assert.ok(refused(miss), miss.text);
      assert.ok(!miss.text.includes('hello'), miss.text);
      const sub = await httpExchange(wild, 'api.example.com');
      assert.ok(served(sub), sub.text);
      const apex = await httpExchange(wild, 'example.com');
      assert.ok(refused(apex), apex.text);
      const deepWild = await httpExchange(wild, 'a.b.example.com');
      assert.ok(refused(deepWild), deepWild.text);
      const rootName = await httpExchange(rooted, 'example.com');
      assert.ok(served(rootName), rootName.text);
      const deep = await httpExchange(rooted, 'a.b.example.com');
      assert.ok(served(deep), deep.text);
      const beside = await httpExchange(rooted, 'notexample.com');
      assert.ok(refused(beside), beside.text);
      const anyHost = await httpExchange(open, 'anywhere.test');
      assert.ok(served(anyHost), anyHost.text);
      const localCert = await peerCN(secure, 'localhost');
      assert.strictEqual(localCert, 'localhost');
      const exactCert = await peerCN(secure, 'api.example.com');
      assert.strictEqual(exactCert, 'api.example.com');
      const wildCert = await peerCN(secure, 'www.example.com');
      assert.strictEqual(wildCert, '*.example.com');
      await expectUnrecognized(secure, 'a.b.example.com');
      await expectUnrecognized(secure, 'other.test');
    },
    { prepare },
  );
});

const tlsGroup = (port, settings = {}) =>
  toSection({
    api: {
      ...settings,
      host: '127.0.0.1',
      ports: [port],
      protocols: ['h2', 'http/1.1'],
      tls: true,
      domains: ['localhost'],
    },
  });

const ADD = readFixture('groups/add.js');

const prepareApi = async (dir) => {
  await writeNamedCert(dir, 'localhost', 'localhost');
  const staticDir = path.join(dir, 'static');
  await fsp.mkdir(staticDir);
  const hello = path.join(staticDir, 'hello.txt');
  await fsp.writeFile(hello, 'hello\n');
  const apiDir = path.join(dir, 'api', 'math');
  await fsp.mkdir(apiDir, { recursive: true });
  await fsp.writeFile(path.join(apiDir, 'add.js'), ADD);
};

const readH2 = (port, headers, payload = '') =>
  new Promise((resolve, reject) => {
    const session = http2.connect(`https://127.0.0.1:${port}`, {
      rejectUnauthorized: false,
      servername: 'localhost',
    });
    let timer = null;
    const finish = (error, value) => {
      clearTimeout(timer);
      session.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    timer = setTimeout(() => {
      finish(new Error(`timeout h2 ${port}`), null);
    }, 3000);
    session.once('error', (error) => {
      finish(error, null);
    });
    const req = session.request(headers);
    const chunks = [];
    let status = 0;
    let location = '';
    req.on('response', (head) => {
      status = head[':status'] ?? 0;
      location = head.location ?? '';
    });
    req.on('data', (chunk) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      finish(null, { status, body, location });
    });
    req.once('error', (error) => {
      finish(error, null);
    });
    if (payload) req.end(payload);
    else req.end();
  });

const wsCall = async (port, packet) => {
  const req = https.get({
    host: '127.0.0.1',
    port,
    servername: 'localhost',
    rejectUnauthorized: false,
    ALPNProtocols: ['http/1.1'],
    headers: {
      Host: 'localhost',
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': 13,
    },
  });
  const signal = AbortSignal.timeout(3000);
  const upgrade = await once(req, 'upgrade', { signal });
  const connection = new Connection(upgrade[1], upgrade[2], { isClient: true });
  try {
    connection.sendText(JSON.stringify(packet));
    const message = await once(connection, 'message', { signal });
    return { status: upgrade[0].statusCode, packet: JSON.parse(message[0]) };
  } finally {
    connection.terminate();
  }
};

test('server groups - one tls port serves h2 and websocket', async () => {
  const port = await reservePort();
  const source = tlsGroup(port);
  await withApp(
    source,
    async (read) => {
      const file = await readH2(port, { ':path': '/hello.txt' });
      assert.strictEqual(file.status, 200, file.body);
      assert.strictEqual(file.body, 'hello\n', plain(read()));
      const headers = {
        ':method': 'POST',
        ':path': '/api/math/add',
        'content-type': 'application/json',
      };
      const payload = JSON.stringify({ a: 2, b: 3 });
      const posted = await readH2(port, headers, payload);
      const api = JSON.parse(posted.body);
      assert.strictEqual(api.type, 'callback', posted.body);
      assert.strictEqual(api.result, 5, posted.body);
      const call = {
        type: 'call',
        id: '1',
        method: 'math/add',
        args: { a: 2, b: 3 },
      };
      const ws = await wsCall(port, call);
      assert.strictEqual(ws.status, 101, plain(read()));
      assert.strictEqual(ws.packet.type, 'callback');
      assert.strictEqual(ws.packet.id, '1');
      assert.strictEqual(ws.packet.result, 5);
    },
    { prepare: prepareApi },
  );
});

// That Metacom limits the streams too
const hasLimits = 'limitMessages' in ServerWsTransport.prototype;
const STREAMS = { skip: !hasLimits && 'Metacom has no limit of streams' };

test('server groups - a group limits streams of HTTP/2', STREAMS, async () => {
  const announced = async (settings) => {
    const port = await reservePort();
    let limit = 0;
    const check = async () => {
      const session = http2.connect(`https://127.0.0.1:${port}`, {
        rejectUnauthorized: false,
        servername: 'localhost',
      });
      const signal = AbortSignal.timeout(3000);
      const [remote] = await once(session, 'remoteSettings', { signal });
      limit = remote.maxConcurrentStreams;
      session.destroy();
    };
    await withApp(tlsGroup(port, settings), check, { prepare: prepareApi });
    return limit;
  };
  assert.strictEqual(await announced({ maxConcurrentStreams: 7 }), 7);
  assert.strictEqual(await announced({}), 100);
});

const readHttps = (port, method, route) =>
  new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      method,
      path: route,
      servername: 'localhost',
      rejectUnauthorized: false,
      headers: { Host: `localhost:${port}`, Connection: 'close' },
      timeout: 3000,
    });
    req.once('response', (res) => {
      res.resume();
      const { statusCode: status, headers } = res;
      res.once('end', () => resolve({ status, location: headers.location }));
    });
    req.once('timeout', () => req.destroy(new Error(`timeout ${port}`)));
    req.once('error', reject);
    req.end();
  });

test('server groups - balance and redirect over tls and h2', async () => {
  const edge = await reservePort();
  const web = await reservePort();
  const api = await reservePort();
  const secure = { tls: true, domains: ['localhost'], host: '127.0.0.1' };
  const both = ['h2', 'http/1.1'];
  const source = toSection({
    edge: { ...secure, ports: [edge], protocols: both, balance: 'api' },
    web: { ...secure, ports: [web], protocols: both, redirect: 'https' },
    api: { ...secure, ports: [api], protocols: ['http/1.1'] },
  });
  const prepare = (dir) => writeNamedCert(dir, 'localhost', 'localhost');
  const target = `https://localhost:${api}/picked?x=1`;
  await withApp(
    source,
    async (read) => {
      const authority = `localhost:${edge}`;
      const get = { ':path': '/picked?x=1', ':authority': authority };
      const sent = await readH2(edge, get);
      assert.strictEqual(sent.status, 302, plain(read()));
      assert.strictEqual(sent.location, target);
      const post = await readH2(edge, { ...get, ':method': 'POST' });
      assert.strictEqual(post.status, 307);
      assert.strictEqual(post.location, target);
      const plainGet = await readHttps(edge, 'GET', '/picked?x=1');
      assert.strictEqual(plainGet.status, 302);
      assert.strictEqual(plainGet.location, target);
      const route = { ':path': '/room', ':authority': `localhost:${web}` };
      const secure = `https://localhost:${edge}/room`;
      const moved = await readH2(web, route);
      assert.strictEqual(moved.status, 301);
      assert.strictEqual(moved.location, secure);
      const movedPlain = await readHttps(web, 'POST', '/room');
      assert.strictEqual(movedPlain.status, 301);
      assert.strictEqual(movedPlain.location, secure);
    },
    { prepare },
  );
});
