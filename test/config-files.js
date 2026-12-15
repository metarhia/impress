'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { createContext } = require('metavm');
const { Config } = require('metaconfiguration');

const { collectConfigErrors } = require('../lib/config.js');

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

const HEX = '0123456789abcdef';
const SESSIONS = { characters: HEX, secret: 'secret', length: 64, expire: 0 };
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

testSection(
  'sessions',
  [
    ['zero expire', { ...SESSIONS, expire: 0 }],
    ['expire longer than a timer', { ...SESSIONS, expire: MONTH_MS }],
  ],
  [
    ...[-1, 1.5, NaN, Infinity, '1000', null].map((expire) => [
      'expire',
      expire,
    ]),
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
