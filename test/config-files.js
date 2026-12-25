'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { createContext } = require('metavm');
const { Config } = require('metaconfiguration');

const { collectConfigErrors, planThreads } = require('../lib/config.js');

const context = createContext({ process });
const fixture = new Config('./test/config', { context });
const loadConfig = async () => {
  const config = await fixture;
  return { ...config };
};

test('config files - required sections are reported by path', async () => {
  const config = await loadConfig();
  for (const key of ['network', 'lifecycle', 'scheduler', 'workers']) {
    const messages = collectConfigErrors({ ...config, [key]: undefined });
    assert.strictEqual(messages.length, 1);
    assert.ok(messages[0].includes(`application/config/${key}.js`));
  }
});

test('config files - valid sections pass', async () => {
  const config = await loadConfig();
  const messages = collectConfigErrors(config);
  assert.deepStrictEqual(messages, []);
});

test('cache size must be a size string with a known unit', async () => {
  const config = await loadConfig();
  const cache = { maxFileSize: '10 mb' };
  assert.deepStrictEqual(collectConfigErrors({ ...config, cache }), []);
  for (const maxFileSize of [null, 10, 'invalid', '10 xb']) {
    const errors = collectConfigErrors({ ...config, cache: { maxFileSize } });
    assert.match(errors.join(' '), /cache.maxFileSize/);
  }
});

test('config/server.js - validate nested groups and port lists', async () => {
  const config = await loadConfig();
  const api = config.server.api;
  for (const invalid of [
    { ports: [] },
    { ports: [[]] },
    { ports: [[1, -1]] },
    { ports: [65536] },
    { ports: [1.5] },
    { protocols: [] },
    { protocols: [''] },
    { transports: ['http'] },
    { tls: null },
    { cors: { origin: 3 } },
    { queue: { concurrency: 1 } },
    { timeouts: { bind: -1, request: 0 } },
    { owner: 'true' },
    { typo: 'yes' },
    { redirect: 'http' },
  ]) {
    const server = { api: { ...api, ...invalid } };
    const errors = collectConfigErrors({ ...config, server });
    const [key] = Object.keys(invalid);
    assert.ok(
      errors.some((error) => error.includes(key)),
      JSON.stringify({ invalid, errors }),
    );
  }
});

test('config - validate group values independently of names', async () => {
  const config = await loadConfig();
  const server = { services: config.server.api };
  assert.deepStrictEqual(collectConfigErrors({ ...config, server }), []);
  assert.ok(collectConfigErrors({ ...config, server: { nagle: true } }).length);
});

test('config/server.js - repeated port fails', async () => {
  const config = await loadConfig();
  config.server = {
    edge: { ports: [8001, [8002, 8001]], protocols: ['http/1.1'] },
    api: { ports: [8002], protocols: ['http/1.1'] },
  };
  const messages = collectConfigErrors(config);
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
  const messages = collectConfigErrors(config);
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
  const messages = collectConfigErrors(config);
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
  const messages = collectConfigErrors(config);
  const text = messages.join('\n');
  assert.ok(text.includes('Unknown balance target "missing"'), text);
  assert.ok(text.includes('balance and redirect cannot be combined'), text);
  assert.ok(text.includes('tls requires tcp'), text);
  assert.ok(text.includes('domains requires tcp'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

test('config/server.js - a front group takes only HTTP', async () => {
  const config = await loadConfig();
  const protocols = ['http/1.1', 'stun.turn'];
  const owners = new Map([['stun.turn', ['fixture']]]);
  const api = { ports: [8001], protocols };
  const check = (edge) => {
    const server = { edge: { ports: [8000], protocols, ...edge }, api };
    return collectConfigErrors({ ...config, server }, { owners });
  };
  assert.deepStrictEqual(check({}), []);
  for (const edge of [{ redirect: 'https' }, { balance: 'api' }]) {
    const messages = check(edge);
    const text = messages.join('\n');
    assert.strictEqual(messages.length, 1, text);
    assert.ok(text.includes('take only http/1.1 and h2 in group "edge"'), text);
  }
  const both = { protocols: ['h2', 'http/1.1'], tls: true, balance: 'api' };
  assert.deepStrictEqual(check(both), []);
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
  const messages = collectConfigErrors(config, { owners });
  const text = messages.join('\n');
  assert.strictEqual(messages.length, 1, text);
  assert.ok(text.includes('domains requires a named protocol'), text);
  assert.ok(text.includes('group "raw"'), text);
  assert.ok(text.includes('application/config/server.js'), text);
});

const QUEUE = { concurrency: 4, size: 8, timeout: 100 };

const sectionMessages = async (section, value) => {
  const config = await loadConfig();
  return collectConfigErrors({ ...config, [section]: value });
};

const testSection = (section, valid, invalid, prefix = '') => {
  const file = `config/${section}.js`;
  for (const [name, value] of valid) {
    test(`${file} - ${prefix}${name} passes`, async () => {
      assert.deepStrictEqual(await sectionMessages(section, value), []);
    });
  }
  for (const [name, value, expected] of invalid) {
    test(`${file} - ${prefix}${name} fails`, async () => {
      const messages = await sectionMessages(section, value);
      const text = messages.join('\n');
      assert.ok(messages.length > 0, 'no messages');
      assert.ok(text.includes(expected), text);
      assert.ok(text.includes(`application/${file}`), text);
    });
  }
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
  ['client switched off', { client: 0 }],
  ['empty', {}],
  ['empty method dictionary', { units: { chat: { methods: {} } } }],
  ['explicit undefined timeout', { timeout: undefined }],
  [
    'maximum timeout with zero queue timeout',
    {
      timeout: 2147483647,
      queue: { ...QUEUE, timeout: 0 },
    },
  ],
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

const SERVICES_INVALID = [
  [
    'array instead of method dictionary',
    { units: { a: { methods: [] } } },
    'units.a.methods',
  ],
  ['array instead of unit', { units: { a: [] } }, 'units.a'],
  ['date instead of unit', { units: { a: new Date(0) } }, 'services.units.a'],
  ['map instead of units', { units: new Map() }, 'services.units'],
  ['array instead of queue', { queue: [] }, 'services.queue'],
  ['empty array instead of units', { units: [] }, 'units'],
  ['null timeout', { timeout: null }, 'services.timeout'],
  ['unknown key', { timout: 1 }, 'Field "services.timout" is not expected'],
  ['negative timeout', { timeout: -1 }, 'timeout'],
  ['fractional grace', { grace: 1.5 }, 'grace'],
  [
    'null method timeout',
    { units: { chat: { methods: { send: { timeout: null } } } } },
    'services.units.chat.methods.send.timeout',
  ],
  [
    'method timer overflow',
    { units: { chat: { methods: { send: { timeout: 2 ** 31 } } } } },
    'services.units.chat.methods.send.timeout',
  ],
  [
    'queue timer overflow',
    { queue: { ...QUEUE, timeout: 2 ** 31 } },
    'services.queue.timeout',
  ],
  ['text timeout', { timeout: 'x' }, 'timeout'],
  ['grace at lifecycle.stop', { grace: 5000 }, 'services.grace must be less'],
  [
    'grace above lifecycle.stop',
    { grace: 9000 },
    'services.grace must be less',
  ],
  ['partial queue', { queue: { concurrency: 1 } }, 'queue.size'],
  ['zero concurrency', { queue: { ...QUEUE, concurrency: 0 } }, 'concurrency'],
  ['negative queue size', { queue: { ...QUEUE, size: -1 } }, 'queue.size'],
  [
    'queue key typo',
    { queue: { ...QUEUE, extra: 1 } },
    'Field "services.queue.extra" is not expected',
  ],
  ['section timeout 0', { timeout: 0 }, 'services.timeout 0 needs a queue'],
  [
    'unit timeout 0',
    { units: { a: { timeout: 0 } } },
    'services.units.a.timeout 0 needs a queue',
  ],
  [
    'unit timeout 0, queue only on a method',
    { units: { a: { timeout: 0, methods: { m: { queue: QUEUE } } } } },
    'services.units.a.timeout 0 needs a queue',
  ],
  [
    'method timeout 0',
    { units: { a: { methods: { m: { timeout: 0 } } } } },
    'services.units.a.methods.m.timeout 0 needs a queue',
  ],
  [
    'unit key typo',
    { units: { a: { method: {} } } },
    'Field "services.units.a.method" is not expected',
  ],
  [
    'method key typo',
    { units: { a: { methods: { m: { queues: QUEUE } } } } },
    'Field "services.units.a.methods.m.queues" is not expected',
  ],
  ...['constructor', 'toString', '__proto__'].map((key) => [
    `undeclared method field ${key}`,
    { units: { chat: { methods: { send: { [key]: 1 } } } } },
    `Field "services.units.chat.methods.send.${key}" is not expected`,
  ]),
  ['units of the wrong type', { units: 5 }, 'units'],
  ['negative client', { client: -1 }, 'services.client'],
  ['fractional client', { client: 1.5 }, 'services.client'],
  ['client above the bound', { client: 2 ** 31 }, 'services.client'],
  ['null client', { client: null }, 'services.client'],
  ['text client', { client: '2' }, 'client'],
  ['unit client', { units: { a: { client: 0 } } }, 'units.a.client'],
  [
    'method client',
    { units: { a: { methods: { m: { client: null } } } } },
    'units.a.methods.m.client',
  ],
  ['null section', null, 'services'],
  ['number section', 5, 'services'],
  ['array section', [], 'services'],
  ['function section', () => 0, 'services'],
  ['null queue', { queue: null }, 'services.queue'],
  ['null units', { units: null }, 'units'],
  ['null unit', { units: { a: null } }, 'units.a'],
  ['null unit queue', { units: { a: { queue: null } } }, 'units.a.queue'],
  ['null methods', { units: { a: { methods: null } } }, 'units.a.methods'],
  [
    'null method',
    { units: { a: { methods: { m: null } } } },
    'units.a.methods.m',
  ],
  [
    'null method queue',
    { units: { a: { methods: { m: { queue: null } } } } },
    'units.a.methods.m.queue',
  ],
  [
    'null queue does not bound timeout 0',
    { timeout: 0, queue: null },
    'services.queue',
  ],
  [
    'null unit queue does not bound timeout 0',
    { queue: QUEUE, units: { a: { timeout: 0, queue: null } } },
    'units.a.queue',
  ],
  [
    'unit name with a dot',
    { units: { 'a.1': { timeout: 1 } } },
    'invalid name "a.1"',
  ],
  [
    'unit name with a slash',
    { units: { 'a/b': { timeout: 1 } } },
    'invalid name "a/b"',
  ],
  ['empty unit name', { units: { '': { timeout: 1 } } }, 'invalid name ""'],
  [
    'method name with a dot',
    { units: { a: { methods: { 'm.n': { timeout: 1 } } } } },
    'invalid name "m.n"',
  ],
  [
    'method name with a slash',
    { units: { a: { methods: { 'm/n': { timeout: 1 } } } } },
    'Field "services.units.a.methods.m/n" invalid name "m/n"',
  ],
];

testSection('services', SERVICES_VALID, SERVICES_INVALID);

const HEX = '0123456789abcdef';
const SESSIONS = { characters: HEX, secret: 'secret', length: 64, expire: 0 };
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

testSection(
  'sessions',
  [
    ['zero expire', { ...SESSIONS, expire: 0 }],
    ['expire longer than a timer', { ...SESSIONS, expire: MONTH_MS }],
    ['the shortest token', { ...SESSIONS, length: 36 }],
  ],
  [
    ...[-1, 1.5, NaN, Infinity, '1000', null].map((expire) => [
      'expire',
      expire,
    ]),
    ...[0, 8, 35, 40.5, NaN, null].map((length) => ['length', length]),
    ...['', 'abc', 'ab'.repeat(8), null].map((text) => ['characters', text]),
    ...['', null].map((text) => ['secret', text]),
  ].map(([field, value]) => [
    `${field} ${value}`,
    { ...SESSIONS, [field]: value },
    `sessions.${field}`,
  ]),
);

const MAX_MS = 2147483647;
const TOGETHER = 'workers.wait and workers.timeout must be at most 2147482647';

testSection(
  'workers',
  [
    ['the longest sum', { pool: 1, wait: 1000, timeout: MAX_MS - 2000 }],
    ['no timeout with the longest wait', { pool: 1, wait: MAX_MS, timeout: 0 }],
  ],
  [
    ['a sum over a timer', { pool: 1, wait: 1001, timeout: MAX_MS - 2000 }],
    ['a timeout without margin', { pool: 1, wait: 0, timeout: MAX_MS }],
  ].map((item) => [...item, TOGETHER]),
);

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

const PROTECTION_INVALID = [
  [
    'unknown key',
    { protects: [] },
    'Field "protection.protects" is not expected',
  ],
  ['unknown session', { session: 'always' }, 'protection.session'],
  ['text requireKey', { requireKey: 'yes' }, 'protection.requireKey'],
  ['text names', { names: 'a' }, 'protection.names'],
  ['empty audience', { names: [''] }, 'protection.names[0]'],
  ['number audience', { names: [1] }, 'protection.names[0]'],
  ['long audience', { names: ['a'.repeat(1025)] }, 'protection.names[0]'],
  ['text protect', { protect: 'gs' }, 'protection.protect'],
  ['number entry', { protect: [1] }, 'protection.protect[0]'],
  ['all traffic', { protect: ['*'] }, 'protection.protect[0]'],
  ['empty entry', { protect: [''] }, 'protection.protect[0]'],
  ['dotted unit', { protect: ['gs.2'] }, 'protection.protect[0]'],
  ['deep entry', { protect: ['gs/a/b'] }, 'protection.protect[0]'],
  ['empty method', { protect: ['gs/'] }, 'protection.protect[0]'],
  ['zero timeout', { timeout: 0 }, 'protection.timeout'],
  ['negative timeout', { timeout: -1 }, 'protection.timeout'],
  ['fractional timeout', { timeout: 1.5 }, 'protection.timeout'],
  ['timer overflow', { timeout: 2 ** 31 }, 'protection.timeout'],
  ['text timeout', { timeout: 'x' }, 'protection.timeout'],
  ['null session', { session: null }, 'protection.session'],
  ['null protect', { protect: null }, 'protection.protect'],
  ['null timeout', { timeout: null }, 'protection.timeout'],
  ['null section', null, 'protection'],
  ['number section', 5, 'protection'],
  ['array section', [], 'protection'],
];

testSection('protection', PROTECTION_VALID, PROTECTION_INVALID);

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
    'server.api.owner',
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

testSection('server', OWNER_VALID, OWNER_INVALID, 'owner: ');

test('config/server.js - planned threads carry owner', () => {
  const server = {
    api: { ports: [8001], protocols: HTTP, owner: true },
    spare: { ports: [8002, 8003], protocols: HTTP },
  };
  const threads = planThreads(server, NETWORK_PLAN);
  const owners = threads.map((thread) => thread.owner);
  assert.deepStrictEqual(owners, [true, false, false]);
});

// Errors of the configuration with these settings of the group api
const apiErrors = (config, settings) => {
  const api = { ...config.server.api, ...settings };
  return collectConfigErrors({ ...config, server: { api } });
};

const CLIENT_LIMITS = {
  maxBodySize: 1000,
  maxInitialBodySize: 500,
  maxMessageSize: 4000,
  maxTextSize: 2000,
  maxInitialTextSize: 1000,
  maxInitialBinarySize: 3000,
  maxInitialUnclaimedBytes: 5000,
  messageTimeout: 500,
  maxCalls: 10,
  maxMalformedPackets: 1,
};

test('config/server.js - limits of a client are positive', async () => {
  const config = await loadConfig();
  const withLimits = (limits) => apiErrors(config, limits);
  assert.deepStrictEqual(withLimits(CLIENT_LIMITS), []);
  for (const field of Object.keys(CLIENT_LIMITS)) {
    for (const value of [0, -1, 1.5, NaN, Infinity, '1000', null]) {
      const errors = withLimits({ [field]: value });
      assert.strictEqual(errors.length, 1, `${field} ${value}`);
      assert.ok(errors[0].includes(`server.api.${field}`), errors[0]);
    }
  }
});

test('config/server.js - planned threads carry limits and origins', () => {
  const origins = ['https://example.com'];
  const server = {
    api: { ports: [8001], protocols: HTTP, ...CLIENT_LIMITS, origins },
    spare: { ports: [8002], protocols: HTTP, maxTextSize: 1 },
  };
  const [api, spare] = planThreads(server, NETWORK_PLAN);
  assert.deepStrictEqual(api.limits, CLIENT_LIMITS);
  assert.deepStrictEqual(api.origins, origins);
  assert.strictEqual(spare.limits.maxTextSize, 1);
  assert.strictEqual(spare.limits.maxBodySize, undefined);
  assert.strictEqual(spare.limits.maxCalls, undefined);
  assert.strictEqual(spare.origins, undefined);
});

test('config/server.js - threads carry limits of requests', async () => {
  const config = await loadConfig();
  const least = { maxPipelined: 2, maxConcurrentStreams: 1, maxConnections: 1 };
  for (const field of Object.keys(least)) {
    const plan = (value) => {
      const api = { ports: [8001], protocols: HTTP, [field]: value };
      const errors = collectConfigErrors({ ...config, server: { api } });
      const [thread] = planThreads({ api }, NETWORK_PLAN);
      return [errors.length, thread[field]];
    };
    assert.deepStrictEqual(plan(4), [0, 4]);
    assert.deepStrictEqual(plan(undefined), [0, undefined]);
    assert.strictEqual(plan(least[field])[0], 0);
    assert.strictEqual(plan(least[field] - 1)[0], 1);
    assert.strictEqual(plan('4')[0], 1);
  }
});

test('config/server.js - a group inherits the send timeout', async () => {
  const config = await loadConfig();
  const timeouts = { bind: 1, request: 2 };
  const plan = (send, own) => {
    const network = { ...config.network, timeouts: { ...timeouts, send } };
    const api = { ports: [8001], protocols: HTTP, ...own };
    const server = { api };
    const errors = collectConfigErrors({ ...config, network, server });
    const [thread] = planThreads(server, network);
    return [errors.length, thread.timeouts.send];
  };
  const faster = { timeouts: { ...timeouts, send: 100 } };
  assert.deepStrictEqual(plan(undefined, {}), [0, undefined]);
  assert.deepStrictEqual(plan(500, {}), [0, 500]);
  assert.deepStrictEqual(plan(500, { timeouts }), [0, 500]);
  assert.deepStrictEqual(plan(500, faster), [0, 100]);
  assert.deepStrictEqual(plan(0, {}), [0, 0]);
  for (const wrong of [-1, 1.5, '500', null, 2 ** 31]) {
    assert.strictEqual(plan(wrong, faster)[0], 1, `${wrong}`);
  }
});

test('config/server.js - origins holds what a browser sends', async () => {
  const config = await loadConfig();
  const withOrigins = (origins) => apiErrors(config, { origins });
  const valid = [
    'https://example.com',
    'HTTPS://Example.com:8443',
    'http://[::1]:8000',
    'http://example.com:443',
    'https://xn--e1afmkfd.example',
    'app://chat',
    'app://chat:80',
    'capacitor://localhost',
    'chrome-extension://abcdefghijklmnop',
  ];
  assert.deepStrictEqual(withOrigins(valid), []);
  assert.deepStrictEqual(withOrigins(['*']), []);
  assert.deepStrictEqual(withOrigins([]), []);
  const invalid = [
    '',
    'example.com',
    'https://example.com/',
    '*.a.b',
    'a b',
    'https://example.com:443',
    'http://example.com:80',
    'https://*.example.com',
    'app://*',
    'https://пример.example',
    'app://пример',
    'app://chat\u200b',
    'http\u017f://example.com',
    'https://example.com:99999',
    'http://127.1',
    'ws://example.com',
    'WSS://example.com',
    'ftp://example.com',
    'file://example.com',
    'blob://example.com',
    'data://example.com',
    'null',
  ];
  for (const origin of invalid) {
    const errors = withOrigins(['https://example.com', origin]);
    assert.strictEqual(errors.length, 1, origin);
    assert.ok(errors[0].includes('server.api.origins[1]'), errors[0]);
  }
  assert.strictEqual(withOrigins('*').length, 1);
  assert.strictEqual(withOrigins(null).length, 1);
});

test('config/server.js - cors.origin is one exact origin or *', async () => {
  const config = await loadConfig();
  const withCors = (cors) => apiErrors(config, { cors });
  const valid = [
    '*',
    'https://example.com',
    'https://example.com:8443',
    'http://[::1]:8000',
    'http://127.0.0.1:8000',
    'capacitor://localhost',
  ];
  for (const origin of valid) {
    assert.deepStrictEqual(withCors({ origin }), [], origin);
  }
  assert.deepStrictEqual(withCors({}), []);
  const invalid = [
    '',
    'null',
    'example.com',
    'https://example.com/',
    'https://example.com:443',
    'https://Example.com',
    'HTTPS://example.com',
    'https://*.example.com',
    'https://a.example, https://b.example',
    'https://a.example\r\nX-Any: 1',
    'app://a,b',
    'app://a\0b',
    'app://пример',
    'app://chat\u200b',
    'http\u017f://example.com',
    'Capacitor://localhost',
    'capacitor://Localhost',
    'wss://example.com',
  ];
  for (const origin of invalid) {
    const errors = withCors({ origin });
    assert.strictEqual(errors.length, 1, origin);
    assert.ok(errors[0].includes('server.api.cors.origin'), errors[0]);
  }
});

test('config/server.js - trustedProxies holds addresses, subnets', async () => {
  const config = await loadConfig();
  const withProxies = (trustedProxies) => apiErrors(config, { trustedProxies });
  const valid = ['127.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8', '::/0'];
  assert.deepStrictEqual(withProxies(valid), []);
  assert.deepStrictEqual(withProxies([]), []);
  const invalid = [
    '127.0.0.1:80',
    '10.0.0.0/33',
    '::/129',
    '10.0.0.0/8/8',
    '10.0.0.0/',
    '10.0.0.0/+8',
    'fe80::1%eth0',
    'proxy.example',
    '',
  ];
  for (let i = 0; i < invalid.length; i++) {
    const errors = withProxies(['127.0.0.1', invalid[i]]);
    assert.strictEqual(errors.length, 1, invalid[i]);
    const field = 'server.api.trustedProxies[1]';
    assert.ok(errors[0].includes(field), errors[0]);
    assert.ok(errors[0].includes('application/config/server.js'));
  }
  assert.strictEqual(withProxies('127.0.0.1').length, 1);
  assert.strictEqual(withProxies(null).length, 1);
});

test('config files - removed settings fail, scale.js is ignored', async () => {
  const config = await loadConfig();
  const removed = { sid: 'token', regenerate: 1, persistent: true, limits: {} };
  const sessions = { ...config.sessions, ...removed };
  const errors = collectConfigErrors({ ...config, sessions });
  for (const field of Object.keys(removed)) {
    const path = `sessions.${field}`;
    assert.ok(
      errors.some((error) => error.includes(path)),
      path,
    );
  }
  const cache = { maxFileSize: '1 mb', size: '50 mb', avoid: [] };
  const cached = collectConfigErrors({ ...config, cache }).join(' ');
  assert.match(cached, /cache\.size/);
  assert.match(cached, /cache\.avoid/);
  const scale = { cloud: 'PrivateCloud', server: '1' };
  assert.deepStrictEqual(collectConfigErrors({ ...config, scale }), []);
});
