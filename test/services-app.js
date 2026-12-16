'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { Metacom } = require('metacom');

const {
  sleep,
  reservePort,
  requestStop,
  call,
  result,
  withApp,
  withClient,
} = require('./helpers/services-harness.js');

test('service discovery works without a system/introspect file', async () => {
  const files = {
    'api/svc.2/file.js': '({ access: "public", method: async () => 2 });',
  };
  await withApp(
    async (port) => {
      await withClient(
        Metacom.connect(`http://127.0.0.1:${port}/api`),
        async (http) => {
          await http.load('svc');
          assert.strictEqual(await http.api.svc.file(), 2);
          assert.strictEqual(await http.api.svc.echo({ text: 'ok' }), 'ok');
        },
      );
      await withClient(
        Metacom.connect(`ws://127.0.0.1:${port}/api`),
        async (host) => {
          await host.load('svc', 'svc.2', 'temp');
          assert.strictEqual(await host.api.svc.echo({ text: 'hi' }), 'hi');
          assert.strictEqual(await host.api.svc.file(), 2);
          assert.strictEqual(await host.api['svc.2'].file(), 2);
          assert.strictEqual(await host.api.temp.one(), 'hidden');
          await host.api.svc.leave();
          await assert.rejects(host.api.svc.echo({ text: 'gone' }), {
            code: 404,
          });
          assert.strictEqual(await host.api.svc.file(), 2);
        },
      );
    },
    {},
    null,
    files,
  );
});

test('an explicit system/introspect controls service discovery', async () => {
  const files = {
    'api/system/introspect.js': `({
      access: 'public',
      method: async () => ({ svc: { echo: ['text'] } }),
    });`,
  };
  await withApp(
    async (port) => {
      await withClient(
        Metacom.connect(`ws://127.0.0.1:${port}/api`),
        async (host) => {
          await host.load('svc');
          assert.strictEqual(await host.api.svc.echo({ text: 'ok' }), 'ok');
          assert.strictEqual(host.api.svc.state, undefined);
        },
      );
    },
    {},
    null,
    files,
  );
});

test('services app - unlisted and removed methods are 404', async () => {
  await withApp(async (port) => {
    const hidden = await call(port, 'svc/hidden');
    assert.strictEqual(hidden.status, 404);
    const unknown = await call(port, 'nothing/echo');
    assert.strictEqual(unknown.status, 404);
    const before = await result(port, 'temp/one');
    assert.strictEqual(before.result, 'hidden');
    const dropped = await result(port, 'svc/drop');
    assert.deepStrictEqual(dropped.result, []);
    const left = await result(port, 'svc/leave');
    assert.strictEqual(left.status, 200);
    const gone = await call(port, 'svc/echo', { text: 'x' });
    assert.strictEqual(gone.status, 404);
    const stale = await call(port, 'svc/leave');
    assert.strictEqual(stale.status, 404);
  });
});

test('services app - session access is enforced', async () => {
  await withApp(async (port) => {
    const reply = await call(port, 'closed/one');
    assert.strictEqual(reply.status, 403);
  });
});

test('services app - timeout answers 408 and aborts the handler', async () => {
  await withApp(async (port) => {
    const reply = await call(port, 'svc/slow', { ms: 3000 });
    assert.strictEqual(reply.status, 408);
    await sleep(50);
    const state = await result(port, 'svc/state');
    assert.deepStrictEqual(state.result.aborted, ['ETIMEOUT']);
  });
});

test('services app - timeout 0 outlives network.timeouts.request', async () => {
  await withApp(async (port) => {
    const started = Date.now();
    const reply = await result(port, 'svc/long', { ms: 700 });
    assert.deepStrictEqual(reply, { status: 200, result: 'done' });
    assert.ok(Date.now() - started >= 650);
    const state = await result(port, 'svc/state');
    assert.deepStrictEqual(state.result.aborted, []);
  });
});

test('services app - work inside the grace period finishes', async () => {
  await withApp(async (port, app) => {
    const running = result(port, 'svc/long', { ms: 600 });
    await sleep(150);
    requestStop(app.child);
    await sleep(100);
    const refused = await call(port, 'svc/echo', { text: 'late' });
    assert.strictEqual(refused.status, 503);
    assert.deepStrictEqual(await running, { status: 200, result: 'done' });
    assert.strictEqual(await app.state.exited, 0, app.state.output);
  });
});

test('services app - work after the grace period is cancelled', async () => {
  await withApp(async (port, app) => {
    const running = result(port, 'svc/long', { ms: 20000 });
    await sleep(150);
    const requested = Date.now();
    requestStop(app.child);
    const reply = await running;
    const waited = Date.now() - requested;
    assert.deepStrictEqual(reply, { status: 200, result: { aborted: 503 } });
    assert.ok(waited >= 1100 && waited < 4500, `${waited}`);
    assert.strictEqual(await app.state.exited, 0, app.state.output);
  });
});

test('services app - only the owner thread registers storage', async () => {
  const ports = [await reservePort(), await reservePort()];
  const groups = () => ({
    api: {
      host: '127.0.0.1',
      ports: [ports[0]],
      protocols: ['http/1.1'],
      owner: true,
    },
    spare: { host: '127.0.0.1', ports: [ports[1]], protocols: ['http/1.1'] },
  });
  await withApp(
    async () => {
      const owner = await result(ports[0], 'who/worker');
      const spare = await result(ports[1], 'who/worker');
      assert.strictEqual(owner.result.owner, true);
      assert.strictEqual(spare.result.owner, false);
      assert.notStrictEqual(owner.result.id, spare.result.id);
      const opened = await result(ports[0], 'owned/root');
      assert.strictEqual(opened.result, 'opened');
      const absent = await call(ports[1], 'owned/root');
      assert.strictEqual(absent.status, 404);
    },
    {},
    groups,
  );
});

test('services app - no owner group leaves every thread unowned', async () => {
  await withApp(async (port) => {
    const reply = await result(port, 'who/worker');
    assert.strictEqual(reply.result.owner, false);
    const absent = await call(port, 'owned/root');
    assert.strictEqual(absent.status, 404);
  });
});
