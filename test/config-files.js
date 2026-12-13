'use strict';

const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert');

const { createContext } = require('metavm');
const { Config } = require('metaconfiguration');

const { CONFIG_SECTIONS, collectConfigErrors } = require('../lib/config.js');
const { planThreads } = require('../lib/config.js');

const root = path.join(__dirname, '..');

const SECTIONS = ['network', 'lifecycle', 'scheduler', 'workers'];

const FORBIDDEN = [
  { key: 'nagle', file: 'network.js' },
  { key: 'queue', file: 'network.js' },
  { key: 'timeouts', file: 'network.js and lifecycle.js' },
  { key: 'scheduler', file: 'scheduler.js' },
  { key: 'workers', file: 'workers.js' },
  { key: 'services', file: 'server.js groups' },
];

const loadConfig = async () => {
  const context = createContext({ process });
  return new Config('./test/config', { context });
};

test('config files - loader checks moved sections', () => {
  for (const name of SECTIONS) {
    assert.ok(CONFIG_SECTIONS.includes(name));
  }
});

test('config files - missing network.js is reported', async () => {
  const config = await loadConfig();
  config.network = undefined;
  const messages = await collectConfigErrors(config, root);
  const text = messages.join('\n');
  const expected = 'network.js is required in application/config/network.js';
  assert.ok(text.includes(expected), text);
});

test('config files - valid sections pass', async () => {
  const config = await loadConfig();
  const messages = await collectConfigErrors(config, root);
  assert.deepStrictEqual(messages, []);
});

for (const item of FORBIDDEN) {
  const name = `config/server.js - ${item.key} names ${item.file}`;
  test(name, async () => {
    const config = await loadConfig();
    const extra = { [item.key]: true };
    config.server = { ...config.server, ...extra };
    const messages = await collectConfigErrors(config, root);
    assert.strictEqual(messages.length, 1);
    const text = messages[0];
    assert.ok(text.includes(item.key), text);
    assert.ok(text.includes(item.file), text);
    assert.ok(text.includes('application/config/server.js'), text);
  });
}

const GROUP_KEYS = ['host', 'ports', 'protocol', 'balancer', 'cors'];

for (const key of GROUP_KEYS) {
  const name = `config/server.js - ${key} belongs on a group`;
  test(name, async () => {
    const config = await loadConfig();
    const extra = { [key]: key === 'ports' ? [1] : 'old' };
    config.server = { ...config.server, ...extra };
    const messages = await collectConfigErrors(config, root);
    assert.strictEqual(messages.length, 1);
    const text = messages[0];
    assert.ok(text.includes(key), text);
    assert.ok(text.includes('group'), text);
    assert.ok(text.includes('application/config/server.js'), text);
  });
}

test('config/server.js - repeated port fails', async () => {
  const config = await loadConfig();
  config.server = {
    edge: { ports: [8001, [8002, 8001]], protocols: ['http/1.1'] },
    api: { ports: [8002], protocols: ['http/1.1'] },
  };
  const messages = await collectConfigErrors(config, root);
  const text = messages.join('\n');
  assert.ok(text.includes('Port 8001 is repeated'), text);
  assert.ok(text.includes('Port 8002 is repeated'), text);
  assert.ok(text.includes('group "edge"'), text);
  assert.ok(text.includes('group "api"'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

test('config/server.js - missing provider names the group', async () => {
  const config = await loadConfig();
  config.server = {
    rtc: { ports: [3478], protocols: ['stun.turn', 'http/1.1'] },
  };
  const messages = await collectConfigErrors(config, root);
  assert.strictEqual(messages.length, 1);
  const text = messages[0];
  assert.ok(text.includes('No provider for protocol "stun.turn"'), text);
  assert.ok(text.includes('group "rtc"'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

test('config/server.js - unknown protocol names the group', async () => {
  const config = await loadConfig();
  config.server = {
    rtc: { ports: [3478], protocols: ['carrier.pigeon'] },
  };
  const messages = await collectConfigErrors(config, root);
  assert.strictEqual(messages.length, 1);
  const text = messages[0];
  assert.ok(text.includes('Unknown protocol "carrier.pigeon"'), text);
  assert.ok(text.includes('group "rtc"'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

test('config/server.js - balance and tls rules', async () => {
  const config = await loadConfig();
  config.server = {
    edge: {
      ports: [8000],
      protocols: ['http/1.1'],
      balance: 'missing',
      redirect: 'https',
    },
    udp: {
      ports: [3478],
      protocols: ['http/1.1'],
      transports: ['udp'],
      tls: true,
      domains: ['turn.example'],
    },
  };
  const messages = await collectConfigErrors(config, root);
  const text = messages.join('\n');
  assert.ok(text.includes('Unknown balance target "missing"'), text);
  assert.ok(text.includes('balance and redirect cannot be combined'), text);
  assert.ok(text.includes('tls requires tcp'), text);
  assert.ok(text.includes('domains requires tcp'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

test('config/server.js - domains on an unnamed protocol fails', async () => {
  const config = await loadConfig();
  config.server = {
    raw: {
      ports: [9],
      protocols: ['raw.bytes'],
      transports: ['tcp'],
      domains: ['example.com'],
    },
  };
  const owners = new Map();
  owners.set('raw.bytes', ['fixture']);
  const messages = await collectConfigErrors(config, root, { owners });
  const text = messages.join('\n');
  assert.strictEqual(messages.length, 1, text);
  assert.ok(text.includes('domains requires a named protocol'), text);
  assert.ok(text.includes('group "raw"'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

const QUEUE = { concurrency: 4, size: 8, timeout: 100 };

const servicesMessages = async (services) => {
  const config = await loadConfig();
  config.services = services;
  return collectConfigErrors(config, root);
};

const SERVICES_VALID = [
  ['absent', undefined],
  [
    'client at every level',
    {
      client: 4,
      units: { a: { client: 2, methods: { m: { client: 1 } } } },
    },
  ],
  ['client at the largest value', { client: 2147483647 }],
  ['empty', {}],
  ['timeout and grace', { timeout: 100, grace: 1000 }],
  ['section timeout 0 with a queue', { timeout: 0, queue: QUEUE }],
  [
    'unit timeout 0 with a section queue',
    {
      queue: QUEUE,
      units: { a: { timeout: 0 } },
    },
  ],
  [
    'unit timeout 0 with its own queue',
    {
      units: { a: { timeout: 0, queue: QUEUE } },
    },
  ],
  [
    'method timeout 0 with its own queue',
    {
      units: { a: { methods: { m: { timeout: 0, queue: QUEUE } } } },
    },
  ],
  [
    'method timeout 0 with the unit queue',
    {
      units: { a: { queue: QUEUE, methods: { m: { timeout: 0 } } } },
    },
  ],
];

for (const [name, services] of SERVICES_VALID) {
  test(`config/services.js - ${name} passes`, async () => {
    assert.deepStrictEqual(await servicesMessages(services), []);
  });
}

const SERVICES_INVALID = [
  ['unknown key', { timout: 1 }, 'Field "timout" is not expected'],
  ['negative timeout', { timeout: -1 }, 'timeout must be an integer'],
  ['fractional grace', { grace: 1.5 }, 'grace must be an integer'],
  ['timer overflow', { timeout: 2 ** 31 }, 'timeout must be an integer'],
  ['text timeout', { timeout: 'x' }, 'timeout'],
  ['grace at lifecycle.stop', { grace: 5000 }, 'grace must be less'],
  ['grace above lifecycle.stop', { grace: 9000 }, 'grace must be less'],
  ['partial queue', { queue: { concurrency: 1 } }, 'queue.size'],
  ['zero concurrency', { queue: { ...QUEUE, concurrency: 0 } }, 'concurrency'],
  ['negative queue size', { queue: { ...QUEUE, size: -1 } }, 'queue.size'],
  [
    'queue key typo',
    { queue: { ...QUEUE, extra: 1 } },
    'Field "extra" is not expected',
  ],
  ['section timeout 0', { timeout: 0 }, 'services.timeout 0 needs a queue'],
  [
    'unit timeout 0',
    { units: { a: { timeout: 0 } } },
    'units.a.timeout 0 needs a queue',
  ],
  [
    'unit timeout 0, queue only on a method',
    { units: { a: { timeout: 0, methods: { m: { queue: QUEUE } } } } },
    'units.a.timeout 0 needs a queue',
  ],
  [
    'method timeout 0',
    { units: { a: { methods: { m: { timeout: 0 } } } } },
    'units.a.methods.m.timeout 0 needs a queue',
  ],
  [
    'unit key typo',
    { units: { a: { method: {} } } },
    'Field "method" is not expected',
  ],
  [
    'method key typo',
    { units: { a: { methods: { m: { queues: QUEUE } } } } },
    'Field "queues" is not expected',
  ],
  ['units of the wrong type', { units: 5 }, 'units'],
  ['zero client', { client: 0 }, 'services.client must be an integer from 1'],
  ['negative client', { client: -1 }, 'services.client must be an integer'],
  ['fractional client', { client: 1.5 }, 'services.client must be an integer'],
  ['client above the bound', { client: 2 ** 31 }, 'services.client must be'],
  ['null client', { client: null }, 'services.client must be an integer'],
  ['text client', { client: '2' }, 'client'],
  [
    'unit client',
    { units: { a: { client: 0 } } },
    'units.a.client must be an integer from 1 to 2147483647',
  ],
  [
    'method client',
    { units: { a: { methods: { m: { client: null } } } } },
    'units.a.methods.m.client must be an integer from 1',
  ],
  ['null section', null, 'services.js must define an object'],
  ['number section', 5, 'services.js must define an object'],
  ['array section', [], 'services.js must define an object'],
  ['function section', () => 0, 'services.js must define an object'],
  ['null queue', { queue: null }, 'services.queue must be an object'],
  ['null units', { units: null }, 'units must be an object'],
  ['null unit', { units: { a: null } }, 'units.a must be an object'],
  [
    'null unit queue',
    { units: { a: { queue: null } } },
    'units.a.queue must be an object',
  ],
  [
    'null methods',
    { units: { a: { methods: null } } },
    'units.a.methods must be an object',
  ],
  [
    'null method',
    { units: { a: { methods: { m: null } } } },
    'units.a.methods.m must be an object',
  ],
  [
    'null method queue',
    { units: { a: { methods: { m: { queue: null } } } } },
    'units.a.methods.m.queue must be an object',
  ],
  [
    'null queue does not bound timeout 0',
    { timeout: 0, queue: null },
    'services.queue must be an object',
  ],
  [
    'null unit queue does not bound timeout 0',
    { queue: QUEUE, units: { a: { timeout: 0, queue: null } } },
    'units.a.queue must be an object',
  ],
  [
    'unit name with a dot',
    { units: { 'a.1': { timeout: 1 } } },
    'unit name "a.1" must not be empty or contain "." or "/"',
  ],
  [
    'unit name with a slash',
    { units: { 'a/b': { timeout: 1 } } },
    'unit name "a/b" must not be empty or contain',
  ],
  [
    'empty unit name',
    { units: { '': { timeout: 1 } } },
    'unit name "" must not be empty',
  ],
  [
    'method name with a dot',
    { units: { a: { methods: { 'm.n': { timeout: 1 } } } } },
    'method name "m.n" must not be empty or contain "." or "/"',
  ],
  [
    'method name with a slash',
    { units: { a: { methods: { 'm/n': { timeout: 1 } } } } },
    'method name "m/n" must not be empty or contain',
  ],
];

for (const [name, services, expected] of SERVICES_INVALID) {
  test(`config/services.js - ${name} fails`, async () => {
    const messages = await servicesMessages(services);
    const text = messages.join('\n');
    assert.ok(messages.length > 0, 'no messages');
    assert.ok(text.includes(expected), text);
    assert.ok(text.includes('application/config/services.js'), text);
  });
}

const protectionMessages = async (protection) => {
  const config = await loadConfig();
  config.protection = protection;
  return collectConfigErrors(config, root);
};

const PROTECTION_VALID = [
  ['absent', undefined],
  ['empty', {}],
  [
    'every field',
    {
      session: 'required',
      requireKey: true,
      names: ['wss://node.example.com'],
      protect: ['gs', 'chat/send', 'unit/m'],
      timeout: 5000,
    },
  ],
  ['session off', { session: 'off' }],
  ['session auto', { session: 'auto' }],
  ['largest timeout', { timeout: 2147483647 }],
];

for (const [name, protection] of PROTECTION_VALID) {
  test(`config/protection.js - ${name} passes`, async () => {
    assert.deepStrictEqual(await protectionMessages(protection), []);
  });
}

const PROTECTION_INVALID = [
  ['unknown key', { protects: [] }, 'Field "protects" is not expected'],
  ['unknown session', { session: 'always' }, 'protection.session'],
  ['text requireKey', { requireKey: 'yes' }, 'protection.requireKey'],
  ['text names', { names: 'a' }, 'protection.names'],
  ['empty audience', { names: [''] }, 'names entry ""'],
  ['number audience', { names: [1] }, 'protection.names[0]'],
  ['long audience', { names: ['a'.repeat(1025)] }, 'names entry'],
  ['text protect', { protect: 'gs' }, 'protection.protect'],
  ['number entry', { protect: [1] }, 'protection.protect[0]'],
  ['all traffic', { protect: ['*'] }, 'protect entry "*"'],
  ['empty entry', { protect: [''] }, 'protect entry ""'],
  ['dotted unit', { protect: ['gs.2'] }, 'protect entry "gs.2"'],
  ['deep entry', { protect: ['gs/a/b'] }, 'protect entry "gs/a/b"'],
  ['empty method', { protect: ['gs/'] }, 'protect entry "gs/"'],
  ['zero timeout', { timeout: 0 }, 'timeout must be an integer from 1'],
  ['negative timeout', { timeout: -1 }, 'timeout must be an integer from 1'],
  ['fractional timeout', { timeout: 1.5 }, 'timeout must be an integer'],
  ['timer overflow', { timeout: 2 ** 31 }, 'timeout must be an integer'],
  ['text timeout', { timeout: 'x' }, 'protection.timeout'],
  ['null session', { session: null }, 'protection.session must not be null'],
  ['null protect', { protect: null }, 'protection.protect must not be null'],
  ['null timeout', { timeout: null }, 'protection.timeout must not be null'],
  ['null section', null, 'protection.js must define an object'],
  ['number section', 5, 'protection.js must define an object'],
  ['array section', [], 'protection.js must define an object'],
];

for (const [name, protection, expected] of PROTECTION_INVALID) {
  test(`config/protection.js - ${name} fails`, async () => {
    const messages = await protectionMessages(protection);
    const text = messages.join('\n');
    assert.ok(messages.length > 0, 'no messages');
    assert.ok(text.includes(expected), text);
    assert.ok(text.includes('application/config/protection.js'), text);
  });
}

const HTTP = ['http/1.1'];
const NETWORK_PLAN = {
  nagle: true,
  timeouts: { bind: 1, request: 1 },
  queue: { concurrency: 1, size: 1, timeout: 1 },
};

const OWNER_VALID = [
  ['one thread', { api: { ports: [8001], protocols: HTTP, owner: true } }],
  [
    'one entry of several ports',
    { api: { ports: [[8001, 8002]], protocols: HTTP, owner: true } },
  ],
  [
    'false on several threads',
    { api: { ports: [8001, 8002], protocols: HTTP, owner: false } },
  ],
  [
    'one owner beside other groups',
    {
      api: { ports: [8001], protocols: HTTP, owner: true },
      spare: { ports: [8002, 8003], protocols: HTTP },
    },
  ],
];

for (const [name, server] of OWNER_VALID) {
  test(`config/server.js - owner: ${name} passes`, async () => {
    const config = await loadConfig();
    config.server = server;
    assert.deepStrictEqual(await collectConfigErrors(config, root), []);
  });
}

const OWNER_INVALID = [
  [
    'two owner groups',
    {
      api: { ports: [8001], protocols: HTTP, owner: true },
      spare: { ports: [8002], protocols: HTTP, owner: true },
    },
    'Only one group can be the owner, found "api" and "spare"',
  ],
  [
    'two threads',
    { api: { ports: [8001, 8002], protocols: HTTP, owner: true } },
    'owner needs exactly one ports entry, which is one thread in group "api"',
  ],
  [
    'not boolean',
    { api: { ports: [8001], protocols: HTTP, owner: 1 } },
    'owner must be boolean in group "api"',
  ],
  [
    'a balancer',
    {
      edge: { ports: [8000], protocols: HTTP, balance: 'api', owner: true },
      api: { ports: [8001], protocols: HTTP },
    },
    'owner cannot be combined with balance or redirect in group "edge"',
  ],
  [
    'a redirect',
    {
      edge: { ports: [8000], protocols: HTTP, redirect: 'https', owner: true },
    },
    'owner cannot be combined with balance or redirect in group "edge"',
  ],
  [
    'a group without an application',
    {
      api: { ports: [8001], protocols: HTTP, application: false, owner: true },
    },
    'owner requires an application group in group "api"',
  ],
];

for (const [name, server, expected] of OWNER_INVALID) {
  test(`config/server.js - owner: ${name} fails`, async () => {
    const config = await loadConfig();
    config.server = server;
    const messages = await collectConfigErrors(config, root);
    const text = messages.join('\n');
    assert.ok(text.includes(expected), text);
    assert.ok(text.includes('application/config/server.js'), text);
  });
}

test('config/server.js - planned threads carry owner', () => {
  const server = {
    api: { ports: [8001], protocols: HTTP, owner: true },
    spare: { ports: [8002, 8003], protocols: HTTP },
  };
  const threads = planThreads(server, NETWORK_PLAN);
  const owners = threads.map((thread) => thread.owner);
  assert.deepStrictEqual(owners, [true, false, false]);
});
