'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { application, prepare } = require('./helpers/services.js');
const { metarhia } = require('../lib/deps.js');
const { readProtection, createServerPolicy } = require('../lib/protection.js');

const { subtle } = globalThis.crypto;
const ALGORITHM = { name: 'Ed25519' };
const USAGES = ['sign', 'verify'];

const createPair = () => subtle.generateKey(ALGORITHM, true, USAGES);

test('startup refuses an incompatible application Metacom', async () => {
  prepare();
  const { metacom } = metarhia;
  const { Context } = metacom;
  try {
    metacom.Context = class {};
    await assert.rejects(application.start(), /endpoint sessions/);
    assert.strictEqual(application.listener, null);
    assert.strictEqual(application.server, null);
  } finally {
    metacom.Context = Context;
  }
});

test('setProtection - keeps keys and callbacks before the server', async () => {
  prepare();
  const { publicKey, privateKey } = await createPair();
  const verify = async () => true;
  const identity = { publicKey, privateKey };
  application.setProtection({ identity, trusted: ['a'], verify });
  const { protection } = application;
  assert.deepStrictEqual(protection.identity, identity);
  assert.notStrictEqual(protection.identity, identity);
  assert.deepStrictEqual(protection.trusted, ['a']);
  assert.strictEqual(protection.verify, verify);
  assert.ok(Object.isFrozen(protection.identity));
});

test('setProtection - an empty call sets nothing to trust', () => {
  prepare();
  application.setProtection({});
  const { protection } = application;
  assert.deepStrictEqual(protection.trusted, []);
  assert.strictEqual(protection.identity, null);
  assert.strictEqual(protection.verify, null);
});

test('setProtection - is refused once the server exists', () => {
  prepare();
  application.server = {};
  assert.throws(() => application.setProtection({}), /before the server/);
  assert.strictEqual(application.protection, null);
});

test('setProtection - is refused a second time', () => {
  prepare();
  application.setProtection({});
  assert.throws(() => application.setProtection({}), /already set/);
});

test('setProtection - is refused without an application server', () => {
  prepare();
  const { kind } = application;
  application.kind = 'worker';
  try {
    assert.throws(() => application.setProtection({}), /no server/);
  } finally {
    application.kind = kind;
  }
  assert.strictEqual(application.protection, null);
});

test('setProtection - is refused while the application stops', () => {
  prepare();
  application.finalization = true;
  assert.throws(() => application.setProtection({}), { code: 503 });
  assert.strictEqual(application.protection, null);
});

test('setProtection - checks its arguments', () => {
  prepare();
  const bad = [
    null,
    'x',
    [],
    { identiy: null },
    { session: 'auto' },
    { identity: null },
    { trusted: null },
    { verify: null },
    { identity: 'key' },
    { identity: 1 },
    { trusted: 'a' },
    { trusted: {} },
    { verify: true },
    { verify: {} },
  ];
  for (const options of bad) {
    assert.throws(() => application.setProtection(options), TypeError);
  }
  assert.strictEqual(application.protection, null);
});

test('setProtection - the sandbox exposes it', () => {
  prepare();
  application.createSandbox();
  const { setProtection } = application.sandbox.application;
  assert.strictEqual(typeof setProtection, 'function');
  setProtection({ trusted: [] });
  assert.ok(application.protection);
});

test('server policy passes the identity factory to Metacom unchanged', () => {
  const identity = async () => null;
  const given = readProtection({ identity });
  const policy = createServerPolicy({}, given, () => false);
  assert.strictEqual(policy.identity, identity);
});

test('readProtection keeps the callback and keys it validated', () => {
  let reads = 0;
  const verify = () => true;
  const trusted = ['first'];
  const policy = readProtection({
    trusted,
    get verify() {
      return ++reads === 1 ? verify : null;
    },
  });
  trusted[0] = 'changed';
  assert.strictEqual(reads, 1);
  assert.strictEqual(policy.verify, verify);
  assert.deepStrictEqual(policy.trusted, ['first']);
});

test('server policy - holds the config, the keys and the selection', () => {
  const protect = () => false;
  const section = {
    session: 'required',
    requireKey: true,
    names: ['a'],
    timeout: 5,
    protect: ['x'],
  };
  const verify = async () => true;
  const given = readProtection({ trusted: ['t'], verify });
  const policy = createServerPolicy(section, given, protect);
  const expected = {
    protect,
    session: 'required',
    requireKey: true,
    names: ['a'],
    timeout: 5,
    trusted: ['t'],
    verify,
  };
  assert.deepStrictEqual(policy, expected);
});

test('server policy - nothing configured selects only', () => {
  const protect = () => false;
  assert.deepStrictEqual(createServerPolicy(undefined, null, protect), {
    protect,
  });
  const empty = createServerPolicy({}, null, protect);
  assert.deepStrictEqual(empty, { protect });
});

test('server policy - an identity object goes to Metacom as is', async () => {
  const { publicKey, privateKey } = await createPair();
  const given = readProtection({ identity: { publicKey, privateKey } });
  const policy = createServerPolicy({}, given, () => false);
  assert.strictEqual(policy.identity, given.identity);
});
