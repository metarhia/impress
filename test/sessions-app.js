'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { delay } = require('metautil');
const { httpGroup } = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const harness = require('./helpers/services-harness.js');
const { call, withApp, connect, withClient } = harness;

const EXPIRE_MS = 1000;

const SESSIONS = {
  characters: 'ABCDEF0123456789',
  length: 64,
  secret: 'secret',
  expire: EXPIRE_MS,
};

const FILES = {
  'api/auth/signin.js': `({
    access: 'public',
    method: async () => {
      const token = api.auth.provider.generateToken();
      await api.auth.provider.createSession(token, { user: 'alice' });
      context.client.startSession(token, { user: 'alice' });
      return token;
    },
  });`,
  'api/auth/restore.js': `({
    access: 'public',
    method: async ({ token }) => {
      const session = await api.auth.provider.readSession(token);
      if (!session) return false;
      return context.client.initializeSession(token, session.data);
    },
  });`,
  'api/auth/drop.js': `({
    access: 'public',
    method: async ({ token }) => api.auth.provider.deleteSession(token),
  });`,
  'api/auth/whoami.js': `({
    access: 'public',
    method: async () => context.session?.state.user ?? '',
  });`,
  'api/work/user.js': `({
    method: async () => context.session.state.user,
  });`,
  'api/work/slow.js': `({
    access: 'public',
    method: async () => {
      await metarhia.metautil.delay(2000);
    },
  });`,
};

test('sessions app - a session expires after its last use', async () => {
  const files = { ...FILES, 'config/sessions.js': toSection(SESSIONS) };
  const check = async (port) => {
    await withClient(connect(port, 'auth', 'work'), async ({ api }) => {
      const token = await api.auth.signin();
      for (let i = 0; i < 4; i++) {
        await delay(EXPIRE_MS / 2);
        assert.strictEqual(await api.work.user(), 'alice');
      }
      await withClient(connect(port, 'auth', 'work'), async (other) => {
        assert.strictEqual(await other.api.auth.restore({ token }), true);
      });
      await delay(EXPIRE_MS + 200);
      await assert.rejects(api.work.user(), { code: 403 });
      assert.strictEqual(await api.auth.restore({ token }), false);

      await api.auth.signin();
      assert.strictEqual(await api.work.user(), 'alice');
      await delay(EXPIRE_MS + 200);
      assert.strictEqual(await api.auth.whoami(), '');
    });
  };
  await withApp(check, files);
});

test('sessions app - a group deadline limits API methods', async () => {
  const timeouts = { bind: 2000, request: 100 };
  const groups = (port) => httpGroup(port, { timeouts });
  const files = {
    ...FILES,
    'config/network.js': toSection({
      nagle: true,
      timeouts: { bind: 2000, request: 10000 },
      queue: { concurrency: 10, size: 10, timeout: 1000 },
    }),
  };
  const check = async (port) => {
    const api = await call(port, 'work/slow');
    assert.strictEqual(api.status, 504, api.text);
    const service = await call(port, 'svc/slow', { ms: 2000 });
    assert.strictEqual(service.status, 504, service.text);
  };
  await withApp(check, files, groups);
});

test('sessions app - a deleted session signs out all connections', async () => {
  const sessions = toSection({ ...SESSIONS, expire: 0 });
  const files = { ...FILES, 'config/sessions.js': sessions };
  const check = async (port) => {
    await withClient(connect(port, 'auth', 'work'), async (first) => {
      const token = await first.api.auth.signin();
      await withClient(connect(port, 'auth', 'work'), async (second) => {
        assert.strictEqual(await second.api.auth.restore({ token }), true);
        assert.strictEqual(await second.api.work.user(), 'alice');
        assert.strictEqual(await first.api.work.user(), 'alice');
        await call(port, 'auth/drop', { token });
        await assert.rejects(first.api.work.user(), { code: 403 });
        await assert.rejects(second.api.work.user(), { code: 403 });
        assert.strictEqual(await first.api.auth.whoami(), '');
        assert.strictEqual(await second.api.auth.whoami(), '');
      });
    });
  };
  await withApp(check, files);
});
