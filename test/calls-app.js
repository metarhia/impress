'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { Metacom } = require('metacom');
const app = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const harness = require('./helpers/services-harness.js');
const { call, withApp, withClient } = harness;

// Text of a thrown error that must stay in the log
const SECRET = 'Connection to /srv/storage refused';

const method = (body, fields = '') =>
  `({ access: 'public', ${fields} method: async (args) => { ${body} } });`;

const ERROR_FILES = {
  'api/err/thrown.js': method(`throw new Error('${SECRET}');`),
  'api/err/coded.js': method(`throw new Error('No such room', { code: 404 });`),
  'api/err/returned.js': method(`return new Error('Returned text');`),
  'api/err/typed.js': method('return args.n;', `parameters: { n: 'number' },`),
  'api/err/result.js': method(`return 'text';`, `returns: 'number',`),
  'api/err/slow.js': method(
    'await metarhia.metautil.delay(300); return 1;',
    'timeout: 50,',
  ),
};

const readError = async (port, name, args = {}) => {
  const reply = await call(port, name, args);
  const { error } = JSON.parse(reply.text);
  return { status: reply.status, ...error };
};

const logged = (running, text) =>
  app.until(() => app.plain(running.state.output).includes(text), 3000);

test('calls app - thrown errors keep their text only with a code', async () => {
  const check = async (port, running) => {
    const thrown = await readError(port, 'err/thrown');
    const hidden = { message: 'Internal Server Error', code: 500 };
    assert.deepStrictEqual(thrown, { status: 500, ...hidden });
    assert.ok(await logged(running, SECRET), running.state.output);
    const coded = await readError(port, 'err/coded');
    assert.deepStrictEqual(coded, {
      status: 404,
      message: 'No such room',
      code: 404,
    });
    const returned = await readError(port, 'err/returned');
    assert.strictEqual(returned.status, 500);
    assert.strictEqual(returned.message, 'Returned text');
    const typed = await readError(port, 'err/typed', { n: 'x' });
    assert.strictEqual(typed.status, 400);
    assert.match(typed.message, /^Invalid parameters type/);
    const result = await readError(port, 'err/result');
    assert.deepStrictEqual(result, { status: 500, ...hidden });
    assert.ok(await logged(running, 'Invalid result type'));
    const slow = await readError(port, 'err/slow');
    assert.strictEqual(slow.status, 408);
    assert.strictEqual(slow.message, 'Timeout of 50ms reached');
    const url = `ws://127.0.0.1:${port}/api`;
    await withClient(Metacom.connect(url), async (metacom) => {
      await metacom.load('err');
      await assert.rejects(metacom.api.err.thrown(), hidden);
      const coded = { message: 'No such room', code: 404 };
      await assert.rejects(metacom.api.err.coded(), coded);
    });
  };
  await withApp(check, {}, undefined, ERROR_FILES);
});

const GUARD = `async () => {
  application.setGuard(async (context, { unit, method }) => {
    if (unit !== 'guarded') return null;
    if (method === 'denied') {
      return new Error('Account is blocked', { code: 403 });
    }
    if (method === 'thrown') throw new Error('${SECRET}');
    if (method === 'other') return 'no';
    return null;
  });
};`;

const JOBS = `({
  work: async () => 'job done',
  tick: async ({ file }) => {
    await node.fs.promises.appendFile(file, '.');
  },
});`;

const TICKS = `node.path.join(process.cwd(), 'ticks.txt')`;

// Pool threads have no server to register the services of the harness
const GUARD_FILES = {
  'lib/svc/start.js': 'async () => {};',
  'lib/guard/start.js': GUARD,
  'lib/jobs.js': JOBS,
  'api/guarded/denied.js': method(`return 'ran';`),
  'api/guarded/thrown.js': method(`return 'ran';`),
  'api/guarded/other.js': method(`return 'ran';`),
  'api/guarded/open.js': method(`return 'ran';`),
  'api/guarded/pool.js': method(
    `return application.invoke({ method: 'lib.jobs.work', args: {} });`,
  ),
  'api/guarded/schedule.js': method(`
    const task = { name: 'guarded', every: '1s', run: 'lib.jobs.tick' };
    return application.scheduler.add({ ...task, args: { file: ${TICKS} } });
  `),
  'api/guarded/ticks.js': method(`
    const text = await node.fs.promises.readFile(${TICKS}, 'utf8')
      .catch(() => '');
    return text.length;
  `),
};

test('calls app - the guard answers before the method', async () => {
  const workers = { 'workers.js': toSection({ ...app.WORKERS, pool: 1 }) };
  const check = async (port, running) => {
    const denied = await readError(port, 'guarded/denied');
    assert.deepStrictEqual(denied, {
      status: 403,
      message: 'Account is blocked',
      code: 403,
    });
    const hidden = { status: 500, message: 'Internal Server Error' };
    const thrown = await readError(port, 'guarded/thrown');
    assert.deepStrictEqual(thrown, { ...hidden, code: 500 });
    assert.ok(await logged(running, SECRET), running.state.output);
    const other = await readError(port, 'guarded/other');
    assert.deepStrictEqual(other, { ...hidden, code: 500 });
    const open = await call(port, 'guarded/open');
    assert.strictEqual(JSON.parse(open.text).result, 'ran');
    // Jobs of other threads do not pass the guard of the application
    const pool = await call(port, 'guarded/pool');
    assert.strictEqual(JSON.parse(pool.text).result, 'job done');
    await call(port, 'guarded/schedule');
    const ticked = async () => {
      const reply = await call(port, 'guarded/ticks');
      return JSON.parse(reply.text).result > 0;
    };
    assert.ok(await app.until(ticked, 5000, 100), running.state.output);
  };
  await withApp(check, workers, undefined, GUARD_FILES);
});

test('calls app - a failing limit key refuses the call with 503', async () => {
  const limits = { 'services.js': toSection({ client: 4 }) };
  const files = {
    'lib/keys/start.js': `async () => {
      application.setLimitKey(() => {
        throw new Error('${SECRET}');
      });
    };`,
  };
  const check = async (port, running) => {
    const refused = await readError(port, 'svc/echo', { text: 'a' });
    assert.deepStrictEqual(refused, {
      status: 503,
      message: 'Service Unavailable',
      code: 503,
    });
    assert.ok(await logged(running, SECRET), running.state.output);
  };
  await withApp(check, limits, undefined, files);
});

const proxied = (trustedProxies) => (port) => {
  const api = { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] };
  if (trustedProxies) api.trustedProxies = trustedProxies;
  return { api };
};

const SOURCE_FILES = {
  'api/net/source.js': method('return context.client.source;'),
};

const readSource = async (port, forwarded) => {
  const headers = { 'Content-Type': 'application/json' };
  if (forwarded) headers['X-Forwarded-For'] = forwarded;
  const options = { path: '/api/net/source', method: 'POST', headers };
  const reply = await app.request(port, options, '{}');
  return JSON.parse(reply.text).result;
};

test('calls app - a trusted proxy names the visitor address', async () => {
  const visitor = '203.0.113.7';
  const trusted = async (port) => {
    assert.strictEqual(await readSource(port), '127.0.0.1');
    assert.strictEqual(await readSource(port, visitor), visitor);
    const chain = `198.51.100.1, ${visitor}`;
    assert.strictEqual(await readSource(port, chain), visitor);
  };
  const groups = proxied(['127.0.0.0/8']);
  await withApp(trusted, {}, groups, SOURCE_FILES);
  const untrusted = async (port) => {
    assert.strictEqual(await readSource(port, visitor), '127.0.0.1');
  };
  await withApp(untrusted, {}, proxied(null), SOURCE_FILES);
});

test('calls app - a wrong trusted proxy stops the start', async () => {
  const port = await app.reservePort();
  const server = proxied(['127.0.0.1:80'])(port);
  const dir = await app.writeApp({ 'config/server.js': toSection(server) });
  try {
    const running = app.spawnApp(dir);
    const code = await app.exited(running, 20000);
    const output = app.plain(running.state.output);
    assert.strictEqual(code, 1, output);
    assert.ok(!output.includes('App started'), output);
    const field = 'api.trustedProxies[0]" expected an address or a subnet';
    assert.ok(output.includes(field), output);
  } finally {
    await app.removeApp(dir);
  }
});

const UPLOAD_FILES = {
  'api/files/upload.js': `({
    access: 'public',
    timeout: 10000,
    method: async ({ streamId }) => {
      const readable = context.client.getStream(streamId);
      const blob = await readable.toBlob();
      const data = Buffer.from(await blob.arrayBuffer());
      const hash = node.crypto.createHash('sha256').update(data);
      return { size: data.length, hash: hash.digest('hex') };
    },
  });`,
};

test('calls app - an upload goes beside calls on one connection', async () => {
  const data = crypto.randomBytes(4 * 1024 * 1024);
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const check = async (port) => {
    const url = `ws://127.0.0.1:${port}/api`;
    await withClient(Metacom.connect(url), async (metacom) => {
      await metacom.load('files', 'svc');
      const uploader = metacom.createBlobUploader(new Blob([data]));
      const upload = metacom.api.files.upload({ streamId: uploader.id });
      const sent = uploader.upload();
      // The queue of the harness services takes 8 calls at once
      for (let i = 0; i < 20; i++) {
        const text = `call ${i}`;
        assert.strictEqual(await metacom.api.svc.echo({ text }), text);
      }
      await sent;
      assert.deepStrictEqual(await upload, { size: data.length, hash });
    });
  };
  await withApp(check, {}, undefined, UPLOAD_FILES);
});
