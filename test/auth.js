'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const auth = require('../lib/auth.js');

const OPTIONS = { characters: 'ABCabc123', secret: 'test-secret', length: 32 };

test('lib/auth - should generate token as non-empty string', () => {
  const provider = auth(OPTIONS);
  const token = provider.generateToken();
  assert.strictEqual(typeof token, 'string');
  assert.ok(token.length > 0);
});

test('lib/auth - settings without a token are refused', () => {
  for (const wrong of [{ length: 3 }, { secret: '' }, { characters: '' }]) {
    const provider = auth({ ...OPTIONS, ...wrong });
    assert.throws(() => provider.generateToken(), /sessions\.js/);
  }
});

test('lib/auth - should create and read session', async () => {
  const provider = auth(OPTIONS);
  const token = 'create-read-token';
  await provider.createSession(token, { userId: 1 });
  const session = await provider.readSession(token);
  assert.strictEqual(session.token, token);
  assert.deepStrictEqual(session.data, { userId: 1 });
});

test('lib/auth - should return null for unknown token', async () => {
  const provider = auth(OPTIONS);
  const session = await provider.readSession('no-such-token-xyz');
  assert.strictEqual(session, null);
});

test('lib/auth - should save updated session data', async () => {
  const provider = auth(OPTIONS);
  const token = 'save-update-token';
  await provider.createSession(token, { step: 1 });
  await provider.saveSession(token, { step: 2 });
  const session = await provider.readSession(token);
  assert.deepStrictEqual(session.data, { step: 2 });
});

test('lib/auth - saveSession should not create missing session', async () => {
  const provider = auth(OPTIONS);
  await provider.saveSession('ghost-token', { data: true });
  const session = await provider.readSession('ghost-token');
  assert.strictEqual(session, null);
});

test('lib/auth - should delete session', async () => {
  const provider = auth(OPTIONS);
  const token = 'delete-me-token';
  await provider.createSession(token, {});
  await provider.deleteSession(token);
  const session = await provider.readSession(token);
  assert.strictEqual(session, null);
});

test('lib/auth - should register and retrieve user', async () => {
  const provider = auth(OPTIONS);
  await provider.registerUser('alice-auth-test', 'pass123');
  const user = await provider.getUser('alice-auth-test');
  assert.strictEqual(user.login, 'alice-auth-test');
  assert.strictEqual(user.password, 'pass123');
});

test('lib/auth - should return undefined for unknown user', async () => {
  const provider = auth(OPTIONS);
  const user = await provider.getUser('no-such-user-xyz');
  assert.strictEqual(user, undefined);
});

test('lib/auth - createSession should accept extra fields', async () => {
  const provider = auth(OPTIONS);
  const token = 'extra-fields-token';
  await provider.createSession(token, { role: 'admin' }, { ip: '127.0.0.1' });
  const session = await provider.readSession(token);
  assert.strictEqual(session.ip, '127.0.0.1');
  assert.deepStrictEqual(session.data, { role: 'admin' });
});

test('lib/auth - a session expires after its last use', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const provider = auth({ ...OPTIONS, expire: 100 });
  const uses = [
    async (token) => provider.readSession(token),
    async (token) => provider.saveSession(token, { step: 2 }),
    async (token) => provider.useSession({ token }),
  ];
  for (const use of uses) {
    await provider.createSession('used', { step: 1 });
    await provider.createSession('idle', { step: 1 });
    t.mock.timers.tick(99);
    await use('used');
    t.mock.timers.tick(99);
    assert.strictEqual(await provider.readSession('idle'), null);
    assert.notStrictEqual(await provider.readSession('used'), null);
    t.mock.timers.tick(100);
    await provider.saveSession('used', { step: 3 });
    assert.strictEqual(await provider.readSession('used'), null);
  }
});

test('lib/auth - zero expire keeps a session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const provider = auth({ ...OPTIONS, expire: 0 });
  await provider.createSession('kept', {});
  t.mock.timers.tick(Number.MAX_SAFE_INTEGER / 2);
  assert.notStrictEqual(await provider.readSession('kept'), null);
  await provider.deleteSession('kept');
});

test('lib/auth - an attached session expires without a stored one', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const provider = auth({ ...OPTIONS, expire: 100 });
  const session = { token: 'attached' };
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(provider.useSession(session), true);
    t.mock.timers.tick(99);
  }
  t.mock.timers.tick(1);
  assert.strictEqual(provider.useSession(session), false);
});

test('lib/auth - providers do not share sessions and accounts', async () => {
  const first = auth(OPTIONS);
  const second = auth(OPTIONS);
  await first.createSession('token', {});
  await first.registerUser('bob', 'password');
  assert.strictEqual(await second.readSession('token'), null);
  assert.strictEqual(await second.getUser('bob'), undefined);
  await second.deleteSession('token');
  assert.notStrictEqual(await first.readSession('token'), null);
});
