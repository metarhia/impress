'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const auth = require('../lib/auth.js');
const {
  application,
  prepare,
  queue,
  callMethod,
  waitFor,
} = require('./helpers/services.js');

const OPTIONS = { characters: 'ABCabc123', secret: 'test-secret', length: 32 };
const EXPIRED = { code: 403, message: 'Session expired' };

// The part of a Metacom client that keeps its session
const createClient = (session) => ({
  source: '192.0.2.1',
  session,
  finalizeSession() {
    this.session = null;
  },
});

// One slot, taken until the test opens the gate
const setup = async (t, access = 'session') => {
  const single = { concurrency: 1, size: 5, timeout: 1000 };
  prepare({ client: 5, units: { svc: { queue: single } } });
  const provider = auth(OPTIONS);
  application.auth = provider;
  t.after(() => {
    application.auth = null;
  });
  const gate = Promise.withResolvers();
  const sessions = [];
  const run = async (args, context) => sessions.push(context.session);
  application.register('svc', { hold: () => gate.promise });
  application.register('svc', { run }, { access });
  const session = { token: 'first' };
  await provider.createSession('first', {});
  const holder = callMethod('svc', 'hold');
  await waitFor(() => application.calls.size === 1);
  const client = createClient(session);
  const waiting = callMethod('svc', 'run', { client, session });
  const open = async () => {
    gate.resolve();
    await holder;
  };
  return { provider, client, waiting, open, sessions };
};

const assertReleased = () => {
  assert.strictEqual(application.calls.size, 0);
  assert.strictEqual(application.services.counts.size, 0);
  assert.strictEqual(application.services.queues.count, 0);
  assert.strictEqual(application.semaphore.counter, queue.concurrency);
};

test('sessions - a waiting call runs in a session that is valid', async (t) => {
  const { waiting, open, sessions } = await setup(t);
  await open();
  await waiting;
  assert.strictEqual(sessions[0].token, 'first');
  assertReleased();
});

test('sessions - a session revoked in the queue stops its call', async (t) => {
  const { provider, client, waiting, open, sessions } = await setup(t);
  await provider.deleteSession('first');
  await open();
  await assert.rejects(waiting, EXPIRED);
  assert.deepStrictEqual(sessions, []);
  assert.strictEqual(client.session, null);
  assertReleased();
});

test('sessions - a waiting call never takes over a new session', async (t) => {
  const { provider, client, waiting, open, sessions } = await setup(t);
  const next = { token: 'second' };
  await provider.createSession('second', {});
  client.session = next;
  await open();
  await assert.rejects(waiting, EXPIRED);
  assert.strictEqual(client.session, next);
  await callMethod('svc', 'run', { client, session: next });
  assert.deepStrictEqual(sessions, [next]);
  assertReleased();
});

test('sessions - a restored session keeps its waiting call', async (t) => {
  const { client, waiting, open, sessions } = await setup(t);
  client.session = { token: 'first' };
  await open();
  await waiting;
  assert.strictEqual(sessions.length, 1);
});

test('sessions - a public call goes on without its session', async (t) => {
  const { provider, waiting, open, sessions } = await setup(t, 'public');
  await provider.deleteSession('first');
  await open();
  await waiting;
  assert.deepStrictEqual(sessions, [null]);
});

test('sessions - a session revoked while the guard waits', async (t) => {
  prepare();
  const provider = auth(OPTIONS);
  application.auth = provider;
  t.after(() => {
    application.auth = null;
    application.guard = null;
  });
  await provider.createSession('first', {});
  application.setGuard(async () => {
    await provider.deleteSession('first');
    return null;
  });
  const run = t.mock.fn(async () => 'done');
  application.register('svc', { run }, { access: 'session' });
  const session = { token: 'first' };
  const context = { client: createClient(session), session };
  await assert.rejects(callMethod('svc', 'run', context), EXPIRED);
  assert.strictEqual(run.mock.callCount(), 0);
  assertReleased();
});
