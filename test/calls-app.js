'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const { Metacom, Client, ServerWsTransport } = require('metacom');
const app = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const harness = require('./helpers/services-harness.js');
const { call, withApp, withClient } = harness;

// The newer Metacom, which escapes its own lines too
const hasMessageLimits = 'limitMessages' in ServerWsTransport.prototype;

// Text of a thrown error that must stay in the log
const SECRET = 'Connection to /srv/storage refused';

const method = (body, fields = '') =>
  `({ access: 'public', ${fields} method: async (args) => { ${body} } });`;

const ERROR_FILES = {
  'api/err/thrown.js': method(`throw new Error('${SECRET}');`),
  'api/err/coded.js': method(`throw new Error('No such room', { code: 404 });`),
  'api/err/decode.js': method(`node.buffer.atob('%');`),
  'api/err/dns.js': method(`
    const error = new TypeError('${SECRET}');
    throw Object.assign(error, { code: 'ETIMEOUT' });
  `),
  'api/err/returned.js': method(`return new Error('Returned text');`),
  'api/err/named.js': method(
    `class NotFound extends Error {}
    return new NotFound('No such room', { code: 404 });`,
    `returns: 'number',`,
  ),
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
    const decode = await readError(port, 'err/decode');
    assert.deepStrictEqual(decode, { status: 500, ...hidden });
    assert.ok(await logged(running, 'InvalidCharacterError'));
    const dns = await readError(port, 'err/dns');
    assert.deepStrictEqual(dns, { status: 500, ...hidden });
    const returned = await readError(port, 'err/returned');
    assert.strictEqual(returned.status, 500);
    assert.strictEqual(returned.message, 'Returned text');
    const named = await readError(port, 'err/named');
    assert.deepStrictEqual(named, coded);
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

const FORGED = 'x\r\n23:00:00  W1  info  Forged line\x1b[2K';

const LOG_FILES = {
  'lib/svc/start.js': 'async () => {};',
  'lib/jobs.js': `({
    fail: async ({ text }) => {
      throw new Error('Job of ' + text);
    },
  });`,
  'api/log/job.js': method(
    `return application.invoke({ method: 'lib.jobs.fail', args });`,
  ),
  'api/log/late.js': method(`
    setTimeout(() => {
      throw new Error('Late for ' + args.text);
    }, 0);
    return 'ok';
  `),
};

const LOG_TEST = 'calls app - failed jobs and uncaught errors leave own lines';
test(LOG_TEST, async () => {
  const workers = { 'workers.js': toSection({ ...app.WORKERS, pool: 1 }) };
  const check = async (port, running) => {
    const isForged = () => {
      const lines = running.state.output.split('\n');
      return lines.some((line) => line.startsWith('23:00:00  W1  info'));
    };
    const escaped = 'x\\u{d}\\u{a}23:00:00  W1  info  Forged line\\u{1b}[2K';
    await call(port, 'log/late', { text: FORGED });
    const late = `uncaughtException: Error: Late for ${escaped}`;
    assert.ok(await logged(running, late), running.state.output);
    assert.ok(!isForged(), running.state.output);
    await call(port, 'log/job', { text: FORGED });
    const job = `Error: Job of ${escaped}`;
    assert.ok(await logged(running, job), running.state.output);
    // The method that waited for the job fails too, Metacom logs that
    if (hasMessageLimits) assert.ok(!isForged(), running.state.output);
  };
  await withApp(check, workers, undefined, LOG_FILES);
});

const UNCAUGHT_FILES = {
  'api/late/fail.js': method(`
    class NotFound extends Error {}
    const values = {
      named: new NotFound('No room'),
      text: 'only a text',
      object: args,
      broken: { get name() { throw new Error('No name'); } },
    };
    setTimeout(() => {
      throw values[args.kind];
    }, 0);
    Promise.reject();
    return 'ok';
  `),
};

test('calls app - an uncaught value of any kind is in the log', async () => {
  const check = async (port, running) => {
    // The name of a warning that is not logged, here in arguments
    const name = 'ExperimentalWarning';
    for (const kind of ['named', 'text', 'object', 'broken']) {
      await call(port, 'late/fail', { kind, name, message: 'an object' });
    }
    const expected = [
      'uncaughtException: NotFound: No room',
      'uncaughtException: only a text',
      'uncaughtException: an object',
      'uncaughtException: [object Object]',
      'unhandledRejection: Error: Unknown',
    ];
    for (const text of expected) {
      assert.ok(await logged(running, text), running.state.output);
    }
  };
  await withApp(check, {}, undefined, UNCAUGHT_FILES);
});

const GUARD = `async () => {
  application.setGuard(async (context, { unit, method }) => {
    if (unit !== 'guarded') return null;
    if (method === 'denied') {
      return new Error('Account is blocked', { code: 403 });
    }
    if (method === 'named') {
      class Denied extends Error {}
      return new Denied('Account is blocked', { code: 403 });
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
  'api/guarded/named.js': method(`return 'ran';`),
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
    const named = await readError(port, 'guarded/named');
    assert.deepStrictEqual(named, denied);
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

const JOB_FILES = {
  'lib/svc/start.js': 'async () => {};',
  'lib/jobs.js': `({
    slow: async () => metarhia.metautil.delay(300),
    dns: async () => {
      const error = new TypeError('${SECRET}');
      throw Object.assign(error, { code: 'ETIMEOUT', syscall: 'queryA' });
    },
    forged: async () => {
      const text = 'Timeout of 50ms reached by /srv/storage';
      throw Object.assign(new TypeError(text), { code: 'ETIMEOUT' });
    },
  });`,
  'api/job/run.js': method(
    `return application.invoke({ method: 'lib.jobs.' + args.job, args: {} });`,
  ),
};

test('calls app - a job that runs out of time is answered 408', async () => {
  const settings = { ...app.WORKERS, pool: 1, timeout: 50 };
  const workers = { 'workers.js': toSection(settings) };
  const check = async (port, running) => {
    const slow = await readError(port, 'job/run', { job: 'slow' });
    const message = 'Timeout of 50ms reached';
    assert.deepStrictEqual(slow, { status: 408, message, code: 408 });
    // Another error with the code of a timeout can tell about the host
    const hidden = { message: 'Internal Server Error', code: 500 };
    for (const job of ['dns', 'forged']) {
      const reply = await readError(port, 'job/run', { job });
      assert.deepStrictEqual(reply, { status: 500, ...hidden }, job);
    }
    assert.ok(await logged(running, SECRET), running.state.output);
  };
  await withApp(check, workers, undefined, JOB_FILES);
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

const limited = (limits) => (port) => {
  const protocols = ['http/1.1'];
  return { api: { host: '127.0.0.1', ports: [port], protocols, ...limits } };
};

const ECHO = { 'api/net/size.js': method('return args.text.length;') };

// Resolves with the code that closes the connection after the message, a
// text or bytes
const sendMessage = async (port, message) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api`);
  await once(socket, 'open');
  const signal = AbortSignal.timeout(3000);
  const closed = once(socket, 'close', { signal });
  socket.send(message);
  try {
    const [{ code }] = await closed;
    return code;
  } finally {
    socket.close();
  }
};

test('calls app - a server group limits body and message', async () => {
  const check = async (port) => {
    const small = await call(port, 'net/size', { text: 'x'.repeat(100) });
    assert.strictEqual(JSON.parse(small.text).result, 100);
    const large = await call(port, 'net/size', { text: 'x'.repeat(1000) });
    assert.strictEqual(large.status, 413);
    assert.strictEqual(await sendMessage(port, 'x'.repeat(3000)), 1009);
  };
  const groups = limited({ maxBodySize: 1000, maxMessageSize: 2000 });
  await withApp(check, {}, groups, ECHO);
});

test('calls app - a server group limits waiting files', async () => {
  const one = 'GET /file.txt HTTP/1.1\r\nHost: a\r\n\r\n';
  const check = async (port, running) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.resume();
    try {
      socket.write(one.repeat(3));
      assert.ok(await app.until(() => socket.closed, 3000));
      assert.ok(await logged(running, 'More than 2 files'));
    } finally {
      socket.destroy();
    }
  };
  const files = { 'static/file.txt': 'text' };
  await withApp(check, {}, limited({ maxPipelined: 2 }), files);
});

const MESSAGE_LIMITS = {
  skip: !hasMessageLimits && 'Metacom has no limits of texts and binary',
};

test('calls app - a server group limits a text', MESSAGE_LIMITS, async () => {
  const check = async (port) => {
    assert.strictEqual(await sendMessage(port, 'x'.repeat(3000)), 1009);
  };
  await withApp(check, {}, limited({ maxTextSize: 2000 }), ECHO);
  await withApp(check, {}, limited({ maxInitialTextSize: 2000 }), ECHO);
});

test('calls app - a server group limits binary', MESSAGE_LIMITS, async () => {
  const check = async (port) => {
    assert.strictEqual(await sendMessage(port, Buffer.alloc(3000)), 1009);
  };
  await withApp(check, {}, limited({ maxInitialBinarySize: 2000 }), ECHO);
});

const hasRefusals = 'busy' in Client.prototype;
const REFUSALS = { skip: !hasRefusals && 'Metacom has no such options' };

const WAIT = {
  'api/net/wait.js': method(
    'await metarhia.metautil.delay(300); return 1;',
    'timeout: 2000,',
  ),
};

test('calls app - a server group limits calls', REFUSALS, async () => {
  const check = async (port) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api`);
    const signal = AbortSignal.timeout(3000);
    await once(socket, 'open', { signal });
    const codes = {};
    socket.addEventListener('message', ({ data }) => {
      const { id, error } = JSON.parse(data);
      codes[id] = error?.code ?? 200;
    });
    try {
      for (const id of ['1', '2', '3']) {
        const packet = { type: 'call', id, method: 'net/wait', args: {} };
        socket.send(JSON.stringify(packet));
      }
      await app.until(() => Object.keys(codes).length === 3, 3000);
      assert.deepStrictEqual(codes, { 1: 200, 2: 200, 3: 429 });
    } finally {
      socket.close();
    }
  };
  await withApp(check, {}, limited({ maxCalls: 2 }), WAIT);
});

test('calls app - a server group limits wrong packets', REFUSALS, async () => {
  const check = async (port) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api`);
    const signal = AbortSignal.timeout(3000);
    await once(socket, 'open', { signal });
    const closed = once(socket, 'close', { signal });
    socket.send('{}');
    socket.send('{}');
    try {
      await closed;
    } finally {
      socket.close();
    }
  };
  await withApp(check, {}, limited({ maxMalformedPackets: 1 }));
});

// Status of an upgrade that a page of the origin asks for
const upgradeFrom = async (port, origin) => {
  const headers = {
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
    'Sec-WebSocket-Version': 13,
  };
  if (origin) headers.Origin = origin;
  const req = http.get({ host: '127.0.0.1', port, path: '/api', headers });
  const signal = AbortSignal.timeout(3000);
  try {
    const answers = [once(req, 'upgrade', { signal }), once(req, 'response')];
    const [res] = await Promise.race(answers);
    return res.statusCode;
  } finally {
    req.destroy();
  }
};

test('calls app - a server group lists origins', REFUSALS, async () => {
  const chat = 'https://chat.example';
  const own = 'https://own.example';
  const other = 'https://other.example';
  const statuses = (port) => {
    const pages = [chat, own, other, null];
    return Promise.all(pages.map((origin) => upgradeFrom(port, origin)));
  };
  const cases = [
    [{}, [101, 101, 101, 101]],
    [{ cors: { origin: chat } }, [101, 403, 403, 101]],
    [{ cors: { origin: chat }, origins: [chat, own] }, [101, 101, 403, 101]],
    [{ cors: { origin: chat }, origins: ['*'] }, [101, 101, 101, 101]],
  ];
  for (const [settings, expected] of cases) {
    const check = async (port) => {
      assert.deepStrictEqual(await statuses(port), expected);
    };
    await withApp(check, {}, limited(settings));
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
