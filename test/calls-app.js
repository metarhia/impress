'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const { chunkEncode } = require('metacom');
const { delay } = require('metautil');
const app = require('./helpers/app.js');
const { toSection, publicMethod } = require('./helpers/section.js');
const harness = require('./helpers/services-harness.js');
const { call, withApp, connect, withClient } = harness;

// Text of a thrown error that must stay in the log
const SECRET = 'Connection to /srv/storage refused';

const ERROR_FILES = {
  'api/err/thrown.js': publicMethod(`throw new Error('${SECRET}');`),
  'api/err/coded.js': publicMethod(
    `throw new Error('No such room', { code: 404 });`,
  ),
  'api/err/decode.js': publicMethod(`node.buffer.atob('%');`),
  'api/err/dns.js': publicMethod(`
    const error = new TypeError('${SECRET}');
    throw Object.assign(error, { code: 'ETIMEOUT' });
  `),
  'api/err/returned.js': publicMethod(`return new Error('Returned text');`),
  'api/err/named.js': publicMethod(
    `class NotFound extends Error {}
    return new NotFound('No such room', { code: 404 });`,
    `returns: 'number',`,
  ),
  'api/err/typed.js': publicMethod(
    'return args.n;',
    `parameters: { n: 'number' },`,
  ),
  'api/err/result.js': publicMethod(`return 'text';`, `returns: 'number',`),
  'api/err/slow.js': publicMethod(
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
    assert.strictEqual(slow.status, 504);
    assert.strictEqual(slow.code, 408);
    assert.strictEqual(slow.message, 'Timeout of 50ms reached');
    await withClient(connect(port, 'err'), async (metacom) => {
      await assert.rejects(metacom.api.err.thrown(), hidden);
      const coded = { message: 'No such room', code: 404 };
      await assert.rejects(metacom.api.err.coded(), coded);
    });
  };
  await withApp(check, ERROR_FILES);
});

const FORGED = 'x\r\n23:00:00  W1  info  Forged line\x1b[2K';

// The section of an app with one worker of the pool
const poolOfOne = (settings = {}) => ({
  'config/workers.js': toSection({ ...app.WORKERS, pool: 1, ...settings }),
});

const LOG_FILES = {
  ...poolOfOne(),
  'lib/svc/start.js': 'async () => {};',
  'lib/jobs.js': `({
    fail: async ({ text }) => {
      throw new Error('Job of ' + text);
    },
  });`,
  'api/log/job.js': publicMethod(
    `return application.invoke({ method: 'lib.jobs.fail', args });`,
  ),
  'api/log/late.js': publicMethod(`
    setTimeout(() => {
      throw new Error('Late for ' + args.text);
    }, 0);
    return 'ok';
  `),
};

const LOG_TEST = 'calls app - failed jobs and uncaught errors leave own lines';
test(LOG_TEST, async () => {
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
    assert.ok(!isForged(), running.state.output);
  };
  await withApp(check, LOG_FILES);
});

const UNCAUGHT_FILES = {
  'api/late/fail.js': publicMethod(`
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
  await withApp(check, UNCAUGHT_FILES);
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
  ...poolOfOne(),
  'lib/svc/start.js': 'async () => {};',
  'lib/guard/start.js': GUARD,
  'lib/jobs.js': JOBS,
  'api/guarded/denied.js': publicMethod(`return 'ran';`),
  'api/guarded/named.js': publicMethod(`return 'ran';`),
  'api/guarded/thrown.js': publicMethod(`return 'ran';`),
  'api/guarded/other.js': publicMethod(`return 'ran';`),
  'api/guarded/open.js': publicMethod(`return 'ran';`),
  'api/guarded/pool.js': publicMethod(
    `return application.invoke({ method: 'lib.jobs.work', args: {} });`,
  ),
  'api/guarded/schedule.js': publicMethod(`
    const task = { name: 'guarded', every: '1s', run: 'lib.jobs.tick' };
    return application.scheduler.add({ ...task, args: { file: ${TICKS} } });
  `),
  'api/guarded/ticks.js': publicMethod(`
    const text = await node.fs.promises.readFile(${TICKS}, 'utf8')
      .catch(() => '');
    return text.length;
  `),
};

test('calls app - the guard answers before the method', async () => {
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
  await withApp(check, GUARD_FILES);
});

const JOB_FILES = {
  ...poolOfOne({ timeout: 50 }),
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
  'api/job/run.js': publicMethod(
    `return application.invoke({ method: 'lib.jobs.' + args.job, args: {} });`,
  ),
};

test('calls app - a job that runs out of time is answered 504', async () => {
  const check = async (port, running) => {
    const slow = await readError(port, 'job/run', { job: 'slow' });
    const message = 'Timeout of 50ms reached';
    assert.deepStrictEqual(slow, { status: 504, message, code: 408 });
    // Another error with the code of a timeout can tell about the host
    const hidden = { message: 'Internal Server Error', code: 500 };
    for (const job of ['dns', 'forged']) {
      const reply = await readError(port, 'job/run', { job });
      assert.deepStrictEqual(reply, { status: 500, ...hidden }, job);
    }
    assert.ok(await logged(running, SECRET), running.state.output);
  };
  await withApp(check, JOB_FILES);
});

test('calls app - a failing limit key refuses the call with 503', async () => {
  const files = {
    'config/services.js': toSection({ client: 4 }),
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
  await withApp(check, files);
});

const limited = (settings) => (port) => app.httpGroup(port, settings);

const SOURCE_FILES = {
  'api/net/source.js': publicMethod('return context.client.source;'),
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
  const groups = limited({ trustedProxies: ['127.0.0.0/8'] });
  await withApp(trusted, SOURCE_FILES, groups);
  const untrusted = async (port) => {
    assert.strictEqual(await readSource(port, visitor), '127.0.0.1');
  };
  await withApp(untrusted, SOURCE_FILES);
});

test('calls app - static logs use the same source as RPC', async () => {
  const visitor = '203.0.113.7';
  const headers = { 'X-Forwarded-For': `198.51.100.1, ${visitor}` };
  const toStdout = app.LOG.toStdout.concat('debug');
  const files = {
    ...SOURCE_FILES,
    'config/log.js': toSection({ ...app.LOG, toStdout }),
    'static/check.txt': 'ok',
  };
  const check = (source) => async (port, running) => {
    const response = await app.request(port, { path: '/check.txt', headers });
    assert.strictEqual(response.status, 200);
    const address = await readSource(port, headers['X-Forwarded-For']);
    assert.strictEqual(address, source);
    const line = `${source}\tGET\t/check.txt\t200`;
    assert.ok(await logged(running, line), running.state.output);
  };
  const groups = limited({ trustedProxies: ['127.0.0.0/8'] });
  await withApp(check(visitor), files, groups);
  await withApp(check('127.0.0.1'), files);
});

test('calls app - a wrong trusted proxy stops the start', async () => {
  const port = await app.reservePort();
  const server = app.httpGroup(port, { trustedProxies: ['127.0.0.1:80'] });
  const dir = await app.writeApp({ 'config/server.js': toSection(server) });
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1, output);
  assert.ok(!output.includes('App started'), output);
  const field = 'api.trustedProxies[0]" expected an address or a subnet';
  assert.ok(output.includes(field), output);
});

const ECHO = { 'api/net/size.js': publicMethod('return args.text.length;') };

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
  await withApp(check, ECHO, groups);
});

test('calls app - a visitor without a session sends less', async () => {
  const check = async (port) => {
    const small = await call(port, 'net/size', { text: 'x'.repeat(100) });
    assert.strictEqual(JSON.parse(small.text).result, 100);
    const large = await call(port, 'net/size', { text: 'x'.repeat(1000) });
    assert.strictEqual(large.status, 413);
  };
  const groups = limited({ maxBodySize: 5000, maxInitialBodySize: 500 });
  await withApp(check, ECHO, groups);
});

test('calls app - a server group limits its connections', async () => {
  const check = async (port) => {
    const connectTo = async () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      await once(socket, 'connect');
      return socket;
    };
    const open = await connectTo();
    const extra = await connectTo();
    const signal = AbortSignal.timeout(3000);
    await once(extra, 'close', { signal });
    assert.strictEqual(open.destroyed, false);
    open.destroy();
    await once(open, 'close', { signal });
    const isServed = async () => {
      const reply = await call(port, 'net/size', { text: 'a' }).catch(
        () => null,
      );
      return reply?.status === 200;
    };
    assert.ok(await app.until(isServed, 3000));
  };
  await withApp(check, ECHO, limited({ maxConnections: 1 }));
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
  await withApp(check, files, limited({ maxPipelined: 2 }));
});

test('calls app - a server group ends a download nobody takes', async () => {
  // More than the buffers of a connection hold, read from the disk
  const size = 32 * 1024 * 1024;
  const download = async (port, pauseMs) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write('GET /large.txt HTTP/1.1\r\nHost: a\r\n');
    socket.write('Connection: close\r\n\r\n');
    await delay(pauseMs);
    let received = 0;
    socket.on('data', (chunk) => {
      received += chunk.length;
    });
    if (!socket.closed) await once(socket, 'close');
    return received;
  };
  const check = async (port) => {
    const whole = await download(port, 0);
    assert.ok(whole > size, `${whole}`);
    const received = await download(port, 1500);
    assert.ok(received < size, `${received}`);
  };
  const files = { 'static/large.txt': 'x'.repeat(size) };
  const timeouts = { bind: 2000, request: 5000, send: 300 };
  await withApp(check, files, limited({ timeouts }));
});

test('calls app - a server group limits a text', async () => {
  const check = async (port) => {
    assert.strictEqual(await sendMessage(port, 'x'.repeat(3000)), 1009);
  };
  await withApp(check, ECHO, limited({ maxTextSize: 2000 }));
  await withApp(check, ECHO, limited({ maxInitialTextSize: 2000 }));
});

test('calls app - a server group limits binary', async () => {
  const check = async (port) => {
    assert.strictEqual(await sendMessage(port, Buffer.alloc(3000)), 1009);
  };
  await withApp(check, ECHO, limited({ maxInitialBinarySize: 2000 }));
});

const WAIT = {
  'api/net/wait.js': publicMethod(
    'await metarhia.metautil.delay(300); return 1;',
    'timeout: 2000,',
  ),
};

test('calls app - a server group limits calls', async () => {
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
  await withApp(check, WAIT, limited({ maxCalls: 2 }));
});

test('calls app - a server group limits wrong packets', async () => {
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

test('calls app - a server group lists origins', async () => {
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

test('calls app - unclaimed bytes are limited before sign-in', async () => {
  const check = async (port) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api`);
    const signal = AbortSignal.timeout(3000);
    const send = (packet) => socket.send(JSON.stringify(packet));
    const upload = (id, size) => {
      send({ type: 'stream', id, size, name: 'a' });
      socket.send(chunkEncode(id, new Uint8Array(size)));
    };
    const reply = async () => {
      const [message] = await once(socket, 'message', { signal });
      return JSON.parse(message.data);
    };
    try {
      await once(socket, 'open', { signal });
      upload('large', 900);
      const refused = await reply();
      assert.strictEqual(refused.id, 'large');
      assert.strictEqual(refused.error.code, 400);
      upload('small', 100);
      const args = { streamId: 'small' };
      send({ type: 'call', method: 'files/upload', id: 'read', args });
      send({ type: 'stream', id: 'small', status: 'end' });
      const accepted = await reply();
      assert.strictEqual(accepted.id, 'read');
      assert.strictEqual(accepted.result.size, 100);
    } finally {
      socket.close();
    }
  };
  await withApp(
    check,
    UPLOAD_FILES,
    limited({ maxInitialUnclaimedBytes: 1000 }),
  );
});

test('calls app - an upload goes beside calls on one connection', async () => {
  const data = crypto.randomBytes(4 * 1024 * 1024);
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const check = async (port) => {
    await withClient(connect(port, 'files', 'svc'), async (metacom) => {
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
  await withApp(check, UPLOAD_FILES);
});
