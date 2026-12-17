'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { Metacom } = require('metacom');
const { toSection } = require('./helpers/section.js');
const { until } = require('./helpers/app.js');
const {
  sleep,
  call,
  result,
  untilState,
  withApp,
  withClient,
} = require('./helpers/services-harness.js');

const BIG = { concurrency: 8, size: 8, timeout: 500 };

const servicesFile = (limits) => ({
  'services.js': toSection({ grace: 1200, queue: BIG, ...limits }),
});

// All tests connect from one address, which is one key by default.
// This key function makes each connection a visitor of its own
const PER_CONNECTION = {
  'lib/keys/start.js': `async () => {
    const keys = new WeakMap();
    let next = 0;
    application.setLimitKey(({ client }) => {
      if (!keys.has(client)) keys.set(client, \`connection \${++next}\`);
      return keys.get(client);
    });
  };`,
};

const connect = async (port) => {
  const url = `ws://127.0.0.1:${port}/api`;
  const metacom = await Metacom.connect(url);
  await metacom.load('svc', 'who');
  return metacom;
};

const untilStarted = (port, count) =>
  untilState(port, (state) => state.started.length >= count);

// Opens a call the server keeps until the caller cancels it
const hold = (metacom, controller) => {
  const options = { signal: controller.signal, timeout: 0 };
  const call = metacom.api.svc.long({ ms: 60000 }, options);
  call.catch(() => undefined);
  return call;
};

const SCOPES = [
  ['method', { units: { svc: { methods: { long: { client: 2 } } } } }, false],
  ['unit', { units: { svc: { client: 2 } } }, true],
  ['application', { client: 2 }, true],
];

for (const [scope, limits, coversEcho] of SCOPES) {
  test(`clients app - the ${scope} limit refuses a third call`, async () => {
    const extra = servicesFile(limits);
    await withApp(
      async (port) => {
        const a = await connect(port);
        const b = await connect(port);
        const controllers = [new AbortController(), new AbortController()];
        try {
          hold(a, controllers[0]);
          hold(a, controllers[1]);
          await untilStarted(port, 2);
          const third = a.api.svc.long({ ms: 10 }, { timeout: 1000 });
          await assert.rejects(third, { code: 429 });
          const echo = a.api.svc.echo({ text: 'a' });
          if (coversEcho) await assert.rejects(echo, { code: 429 });
          else assert.strictEqual(await echo, 'a');
          // another client is not affected by the first one's limit
          assert.strictEqual(await b.api.svc.echo({ text: 'b' }), 'b');
          const fresh = new AbortController();
          hold(b, fresh);
          await untilStarted(port, 3);
          fresh.abort();
        } finally {
          for (const controller of controllers) controller.abort();
          a.close();
          b.close();
        }
      },
      extra,
      undefined,
      PER_CONNECTION,
    );
  });
}

test('clients app - a cancel frees the slot for the same client', async () => {
  const limits = { units: { svc: { methods: { long: { client: 1 } } } } };
  await withApp(async (port) => {
    const a = await connect(port);
    try {
      const controller = new AbortController();
      hold(a, controller);
      await untilStarted(port, 1);
      await assert.rejects(a.api.svc.long({ ms: 10 }), { code: 429 });
      controller.abort();
      const options = { timeout: 5000 };
      for (let i = 0; i < 40; i++) {
        await sleep(25);
        const attempt = await a.api.svc.long({ ms: 10 }, options).then(
          (value) => value,
          (error) => error,
        );
        if (attempt === 'done') return;
        assert.strictEqual(attempt.code, 429);
      }
      assert.fail('the slot was not freed after the cancel');
    } finally {
      a.close();
    }
  }, servicesFile(limits));
});

test('a 408 retains the client slot while the handler runs', async () => {
  const limits = { units: { svc: { methods: { ignore: { client: 1 } } } } };
  await withApp(async (port) => {
    await withClient(connect(port), async (a) => {
      await assert.rejects(a.api.svc.ignore({ ms: 1500 }), { code: 408 });
      await assert.rejects(a.api.svc.ignore({ ms: 1 }), { code: 429 });
      const state = (await result(port, 'svc/state')).result;
      assert.strictEqual(state.ignoring, 1);
    });
  }, servicesFile(limits));
});

const KEYED = {
  'api/auth/signin.js': `({
    access: 'public',
    method: async ({ user }) => {
      const token = api.auth.provider.generateToken();
      await api.auth.provider.createSession(token, { user });
      context.client.startSession(token, { user });
      return token;
    },
  });`,
  'lib/keys/start.js': `async () => {
    application.setLimitKey(({ client }) => {
      const user = client.session?.state.user;
      return user ? \`account:\${user}\` : undefined;
    });
  };`,
};

// One running call of svc/long for each visitor, without a deadline
const LONG_ONCE = servicesFile({
  units: { svc: { methods: { long: { client: 1, timeout: 0 } } } },
});

const connectAs = async (port, user = '') => {
  const metacom = await connect(port);
  await metacom.load('auth');
  if (user) await metacom.api.auth.signin({ user });
  return metacom;
};

const callLong = async (port) => {
  const reply = await call(port, 'svc/long', { ms: 10 });
  return reply.status;
};

test('clients app - HTTP and WebSocket of one address share', async () => {
  await withApp(async (port) => {
    const a = await connect(port);
    const controller = new AbortController();
    try {
      hold(a, controller);
      await untilStarted(port, 1);
      assert.strictEqual(await callLong(port), 429);
      controller.abort();
      const isFree = async () => {
        const status = await callLong(port);
        return status === 200;
      };
      assert.ok(await until(isFree, 3000, 25));
    } finally {
      controller.abort();
      a.close();
    }
  }, LONG_ONCE);
});

test('clients app - signed-in accounts are counted apart', async () => {
  await withApp(
    async (port) => {
      const alice = await connectAs(port, 'alice');
      const bob = await connectAs(port, 'bob');
      const controllers = [new AbortController(), new AbortController()];
      try {
        hold(alice, controllers[0]);
        hold(bob, controllers[1]);
        await untilStarted(port, 2);
        const again = alice.api.svc.long({ ms: 10 });
        await assert.rejects(again, { code: 429 });
        // A visitor who has not signed in counts by the address
        assert.strictEqual(await callLong(port), 200);
      } finally {
        for (const controller of controllers) controller.abort();
        alice.close();
        bob.close();
      }
    },
    LONG_ONCE,
    undefined,
    KEYED,
  );
});

test('clients app - a sign-in during a call frees its count', async () => {
  await withApp(
    async (port) => {
      const a = await connectAs(port);
      const controller = new AbortController();
      try {
        hold(a, controller);
        await untilStarted(port, 1);
        assert.strictEqual(await callLong(port), 429);
        await a.api.auth.signin({ user: 'alice' });
        controller.abort();
        await untilState(port, (state) => state.aborted.length === 1);
        assert.strictEqual(await callLong(port), 200);
        assert.strictEqual(await a.api.svc.long({ ms: 10 }), 'done');
      } finally {
        controller.abort();
        a.close();
      }
    },
    LONG_ONCE,
    undefined,
    KEYED,
  );
});
