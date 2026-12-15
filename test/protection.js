'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { application, prepare } = require('./helpers/services.js');
const { metarhia } = require('../lib/deps.js');
const { readProtection, checkGivenIdentity } = require('../lib/protection.js');
const { createServerPolicy } = require('../lib/protection.js');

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

// Records what the keys of this process sign
const spySign = () => {
  const calls = [];
  const original = subtle.sign;
  subtle.sign = function sign(...args) {
    calls.push(Buffer.from(args[2]).toString('latin1'));
    return original.apply(this, args);
  };
  const restore = () => {
    delete subtle.sign;
  };
  return { calls, restore };
};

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

test('readProtection - an identity function is kept as given', () => {
  const identity = async () => null;
  assert.strictEqual(readProtection({ identity }).identity, identity);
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

test('identity - a matching pair passes, a mismatched one fails', async () => {
  const first = await createPair();
  const second = await createPair();
  const { publicKey, privateKey } = first;
  await checkGivenIdentity({ publicKey, privateKey });
  const mismatched = { publicKey, privateKey: second.privateKey };
  await assert.rejects(checkGivenIdentity(mismatched), /does not match/);
  const ecdsa = { name: 'ECDSA', namedCurve: 'P-256' };
  const pair = await subtle.generateKey(ecdsa, true, USAGES);
  await checkGivenIdentity(pair);
  const crossed = { publicKey, privateKey: pair.privateKey };
  await assert.rejects(checkGivenIdentity(crossed), /does not match/);
  const broken = { publicKey: 'key', privateKey };
  await assert.rejects(checkGivenIdentity(broken), /does not match/);
});

test('identity - a public key that does not export fails', async () => {
  const { publicKey, privateKey } = await createPair();
  const spki = await subtle.exportKey('spki', publicKey);
  const closed = await subtle.importKey('spki', spki, ALGORITHM, false, [
    'verify',
  ]);
  const identity = { publicKey: closed, privateKey };
  await assert.rejects(checkGivenIdentity(identity), /must be extractable/);
});

test('identity - the probe signs a label no handshake can use', async () => {
  const { publicKey, privateKey } = await createPair();
  const spy = spySign();
  try {
    await checkGivenIdentity({ publicKey, privateKey });
  } finally {
    spy.restore();
  }
  assert.strictEqual(spy.calls.length, 1);
  const [label] = spy.calls;
  assert.ok(!label.startsWith('metacom/1 initiator'));
  assert.ok(!label.startsWith('metacom/1 responder'));
  assert.ok(label.length !== 'metacom/1 responder'.length + 32);
});

test('identity - a signing hook is not probed', async () => {
  const { publicKey } = await createPair();
  const other = await createPair();
  let signed = 0;
  const sign = async () => {
    signed++;
    return new Uint8Array(64);
  };
  const spy = spySign();
  try {
    await checkGivenIdentity({ publicKey, sign });
    await checkGivenIdentity({ publicKey: other.publicKey, sign });
  } finally {
    spy.restore();
  }
  assert.strictEqual(signed, 0);
  assert.strictEqual(spy.calls.length, 0);
});

test('identity - no identity and a null identity pass', async () => {
  await checkGivenIdentity(null);
  await checkGivenIdentity(undefined);
  await checkGivenIdentity(async () => null);
});

test('identity - a function is asked once, probed per key', async () => {
  const first = await createPair();
  const second = await createPair();
  const { publicKey } = first;
  const good = { publicKey, privateKey: first.privateKey };
  const bad = { publicKey, privateKey: second.privateKey };
  let asked = 0;
  const given = async () => {
    asked++;
    return good;
  };
  await checkGivenIdentity(given);
  assert.strictEqual(asked, 1);
  await assert.rejects(
    checkGivenIdentity(async () => bad),
    /does not match/,
  );
  const policy = createServerPolicy(
    {},
    readProtection({ identity: given }),
    () => false,
  );
  const spy = spySign();
  try {
    assert.strictEqual(await policy.identity(), good);
    assert.strictEqual(await policy.identity(), good);
  } finally {
    spy.restore();
  }
  assert.strictEqual(spy.calls.length, 0);
  const wrapped = readProtection({ identity: async () => bad });
  const refused = createServerPolicy({}, wrapped, () => false);
  await assert.rejects(refused.identity(), /does not match/);
});
