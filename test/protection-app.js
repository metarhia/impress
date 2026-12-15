'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createHash } = require('node:crypto');

const { Metacom } = require('metacom');
const { subtle } = globalThis.crypto;

const {
  call,
  requestStop,
  result,
  sleep,
  untilState,
  withApp,
} = require('./helpers/services-harness.js');
const { readFixture, toSection } = require('./helpers/section.js');

const START = readFixture('protection/start.js');
const SECRET = readFixture('protection/secret.js');
const PLAIN = readFixture('protection/plain.js');
const WHO = readFixture('protection/who.js');
const BIND = readFixture('protection/bind.js');
const INSPECT = readFixture('protection/inspect.js');

const FILES = {
  'lib/svc/start.js': START,
  'api/papi/secret.js': SECRET,
  'api/papi/open.js': PLAIN,
  'api/fed/a.js': SECRET,
  'api/fed/b.js': PLAIN,
  'api/papi/who.js': WHO,
  'api/bnd/export.js': BIND,
  'api/bnd/inspect.js': INSPECT,
};

const PROTECT = ['cfg', 'part/secret', 'papi/secret', 'papi/who', 'fed'];
const SEALED = [...PROTECT, 'shut'];
const config = (section) => ({ 'protection.js': toSection(section) });

const run = (check, section = { protect: PROTECT }) =>
  withApp(check, config(section), null, FILES);

const connect = async (port, ...units) => {
  const metacom = await Metacom.connect(`ws://127.0.0.1:${port}/api`);
  await metacom.load(...units);
  return metacom;
};

const UNITS = ['open', 'shut', 'part', 'cfg', 'both', 'temp', 'papi', 'fed'];

test('protection app - unsealed calls to protected methods fail', async () => {
  await run(async (port) => {
    const metacom = await connect(port, ...UNITS);
    try {
      const { api } = metacom;
      const refused = [
        api.shut.ping,
        api.part.secret,
        api.cfg.a,
        api.cfg.b,
        api.both.one,
        api.temp.one,
        api.papi.secret,
        api.fed.a,
        api.fed.b,
      ];
      for (const method of refused) {
        await assert.rejects(method(), { code: 'EPROTECTION' });
      }
      assert.deepStrictEqual(await api.open.ran(), []);
    } finally {
      metacom.close();
    }
  });
});

test('protection app - unprotected methods work unsealed', async () => {
  await run(async (port) => {
    const metacom = await connect(port, ...UNITS);
    try {
      const { api } = metacom;
      assert.strictEqual(await api.open.ping(), 'pong');
      assert.strictEqual(await api.part.plain(), 'part/plain');
      assert.strictEqual(await api.papi.open(), 'plain');
      assert.deepStrictEqual(await api.open.ran(), ['part/plain']);
    } finally {
      metacom.close();
    }
  });
});

test('protection app - protected methods are refused over HTTP', async () => {
  await run(async (port) => {
    const names = ['shut/ping', 'part/secret', 'cfg/a', 'papi/secret', 'fed/b'];
    for (const name of names) {
      const reply = await call(port, name);
      assert.strictEqual(reply.status, 403, name);
      const { error } = JSON.parse(reply.text);
      assert.strictEqual(error.code, 'EPROTECTION', name);
    }
    assert.deepStrictEqual((await result(port, 'open/ran')).result, []);
    assert.strictEqual((await result(port, 'open/ping')).result, 'pong');
    assert.strictEqual((await result(port, 'papi/open')).result, 'plain');
  });
});

test('protection app - introspection stays open unless listed', async () => {
  await run(async (port) => {
    const metacom = await connect(port, 'part', 'papi');
    try {
      const { part, papi } = metacom.api;
      assert.strictEqual(typeof part.plain, 'function');
      assert.strictEqual(typeof part.secret, 'function');
      assert.strictEqual(typeof papi.open, 'function');
      assert.strictEqual(typeof papi.secret, 'function');
    } finally {
      metacom.close();
    }
  });
  await run(
    async (port) => {
      const metacom = await Metacom.connect(`ws://127.0.0.1:${port}/api`);
      try {
        await assert.rejects(metacom.load('part'), { code: 'EPROTECTION' });
      } finally {
        metacom.close();
      }
    },
    { protect: ['system/introspect'] },
  );
});

test('protection app - an unregistered unit leaves no protection', async () => {
  await run(async (port) => {
    const before = await call(port, 'temp/one');
    assert.strictEqual(before.status, 403);
    assert.strictEqual((await call(port, 'open/leave')).status, 200);
    const gone = await call(port, 'temp/one');
    assert.strictEqual(gone.status, 404);
    const metacom = await connect(port, 'temp');
    try {
      assert.strictEqual(metacom.api.temp, undefined);
    } finally {
      metacom.close();
    }
    assert.strictEqual((await call(port, 'open/again')).status, 200);
    const again = await result(port, 'temp/one');
    assert.deepStrictEqual(again, { status: 200, result: 'again/one' });
  });
});

const ALGORITHM = { name: 'Ed25519' };

const createPair = async () => {
  const keys = await subtle.generateKey(ALGORITHM, true, ['sign', 'verify']);
  const spki = Buffer.from(await subtle.exportKey('spki', keys.publicKey));
  const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', keys.privateKey));
  const hash = createHash('sha256').update(spki).digest('hex');
  const fingerprint = `sha-256:${hash}`;
  const { publicKey, privateKey } = keys;
  const text = {
    spki: spki.toString('base64'),
    pkcs8: pkcs8.toString('base64'),
  };
  return { publicKey, privateKey, fingerprint, ...text };
};

// A start hook of its own: the keys of the server come from the sandbox
const identityHook = (body, server, other = server) => `async () => {
  const { subtle } = node.crypto.webcrypto;
  const algorithm = { name: 'Ed25519' };
  const decode = (text) => node.buffer.Buffer.from(text, 'base64');
  const publicKey = await subtle.importKey(
    'spki', decode('${server.spki}'), algorithm, true, ['verify']);
  const privateKey = await subtle.importKey(
    'pkcs8', decode('${other.pkcs8}'), algorithm, false, ['sign']);
  ${body}
};
`;

const withProtection = async (hook, section, check) => {
  const files = { ...FILES, 'lib/prot/start.js': hook };
  await withApp(check, config(section), null, files);
};

const sealed = (server, client, protect = SEALED) => ({
  protection: {
    trusted: [server.fingerprint],
    identity: { publicKey: client.publicKey, privateKey: client.privateKey },
    protect,
  },
});

const untilFailed = async (metacom) => {
  const limit = Date.now() + 3000;
  while (metacom.protection.endpoint.state !== 'failed') {
    if (Date.now() > limit) throw new Error('The session did not fail');
    await sleep(10);
  }
};

// A session that fails closes the connection, and the plain introspection
// of load() may or may not be answered before that, so the test waits for
// the failed state and asks the session why
const fails = async (metacom, code) => {
  await untilFailed(metacom);
  assert.strictEqual(metacom.protection.endpoint.code, code);
};

const open = (port, options) =>
  Metacom.connect(`ws://127.0.0.1:${port}/api`, options);

test('shutdown sends the final sealed WebSocket reply', async () => {
  const server = await createPair();
  const client = await createPair();
  const protect = ['svc/long'];
  const hook = identityHook(
    `application.setProtection({
    identity: { publicKey, privateKey },
    trusted: ['${client.fingerprint}'],
  });`,
    server,
  );
  const extra = {
    ...config({ protect, requireKey: true }),
    'services.js': toSection({ grace: 0, timeout: 10000 }),
  };
  await withApp(
    async (port, app) => {
      const metacom = await open(port, sealed(server, client, protect));
      try {
        await metacom.load('svc');
        const reply = metacom.api.svc.long({ ms: 20000 }, { timeout: 5000 });
        await untilState(port, (state) => state.started.includes(20000));
        assert.strictEqual(metacom.protection.endpoint.state, 'established');
        requestStop(app.child);
        assert.deepStrictEqual(await reply, { aborted: 503 });
        assert.strictEqual(await app.state.exited, 0, app.state.output);
      } finally {
        metacom.close();
      }
    },
    extra,
    null,
    { 'lib/keys/start.js': hook },
  );
});

test('protection app - sealed calls run with the key of the peer', async () => {
  const server = await createPair();
  const client = await createPair();
  const body = `application.setProtection({
    identity: { publicKey, privateKey, credential: { node: 'n1' } },
    trusted: ['${client.fingerprint}'],
  });`;
  const hook = identityHook(body, server);
  const section = { protect: PROTECT, requireKey: true };
  await withProtection(hook, section, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await metacom.load(...UNITS);
      const { api } = metacom;
      const peer = client.fingerprint;
      const expected = { sealed: true, state: 'established', peer };
      assert.deepStrictEqual(await api.shut.who(), expected);
      assert.deepStrictEqual(await api.papi.secret(), 'secret');
      assert.strictEqual(await api.cfg.a(), 'cfg/a');
      assert.deepStrictEqual(await api.papi.who(), { sealed: true, peer });
      const { endpoint } = metacom.protection;
      assert.strictEqual(endpoint.peer.credential.node, 'n1');
      assert.strictEqual(endpoint.peer.fingerprint, server.fingerprint);
      // The session names its peer, not the sender of an unsealed call
      const plain = await api.open.who();
      assert.deepStrictEqual(plain, {
        sealed: false,
        state: 'established',
        peer,
      });
      assert.deepStrictEqual(
        await api.open.ran(),
        ['shut/ping', 'cfg/a'].slice(1),
      );
    } finally {
      metacom.close();
    }
  });
});

test('protection app - requireKey refuses a client without a key', async () => {
  const server = await createPair();
  const client = await createPair();
  const body = `application.setProtection({
    identity: { publicKey, privateKey },
    trusted: ['${client.fingerprint}'],
  });`;
  const hook = identityHook(body, server);
  const section = { protect: PROTECT, requireKey: true };
  await withProtection(hook, section, async (port) => {
    const keyless = {
      protection: { trusted: [server.fingerprint], protect: SEALED },
    };
    const metacom = await open(port, keyless);
    try {
      await fails(metacom, 'EUNTRUSTED');
    } finally {
      metacom.close();
    }
    const stranger = await createPair();
    const other = await open(port, sealed(server, stranger));
    try {
      await fails(other, 'EUNTRUSTED');
    } finally {
      other.close();
    }
  });
});

test('protection app - verify decides which peers are accepted', async () => {
  const server = await createPair();
  const client = await createPair();
  const body = `application.setProtection({
    identity: { publicKey, privateKey },
    verify: async (peer) => peer.fingerprint === '${client.fingerprint}',
  });`;
  const hook = identityHook(body, server);
  const section = { protect: PROTECT, requireKey: true };
  await withProtection(hook, section, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await metacom.load('shut');
      assert.strictEqual(
        (await metacom.api.shut.who()).peer,
        client.fingerprint,
      );
    } finally {
      metacom.close();
    }
    const stranger = await open(port, sealed(server, await createPair()));
    try {
      await fails(stranger, 'EUNTRUSTED');
    } finally {
      stranger.close();
    }
  });
});

test('protection app - names limit the audiences answered', async () => {
  const server = await createPair();
  const client = await createPair();
  const hook = identityHook(
    'application.setProtection({ identity: { publicKey, privateKey } });',
    server,
  );
  const section = { protect: PROTECT, names: ['wss://elsewhere.example'] };
  await withProtection(hook, section, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await fails(metacom, 'EUNTRUSTED');
    } finally {
      metacom.close();
    }
  });
});

test('protection app - a required session refuses a plain client', async () => {
  const server = await createPair();
  const hook = identityHook(
    'application.setProtection({ identity: { publicKey, privateKey } });',
    server,
  );
  const section = { protect: PROTECT, session: 'required', timeout: 500 };
  await withProtection(hook, section, async (port) => {
    const metacom = await open(port);
    try {
      await assert.rejects(metacom.load('open'), { code: 'EPROTECTION' });
    } finally {
      metacom.close();
    }
  });
});

test('protection app - a server without identity cannot seal', async () => {
  const server = await createPair();
  const client = await createPair();
  await run(async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await metacom.load('shut', 'open');
      await assert.rejects(metacom.api.shut.ping(), { code: 'EPROTECTION' });
      assert.strictEqual(await metacom.api.open.ping(), 'pong');
      assert.deepStrictEqual(await metacom.api.open.ran(), []);
    } finally {
      metacom.close();
    }
  });
});

test('protection app - a mismatched key pair fails start', async () => {
  const server = await createPair();
  const other = await createPair();
  const body =
    'application.setProtection({ identity: { publicKey, privateKey } });';
  const hook = identityHook(body, server, other);
  await assert.rejects(
    withProtection(hook, { protect: PROTECT }, async () => {}),
    /does not match publicKey/,
  );
});

test('protection app - a mismatched function fails start', async () => {
  const server = await createPair();
  const other = await createPair();
  const body = `application.setProtection({
    identity: async () => ({ publicKey, privateKey }),
  });`;
  const hook = identityHook(body, server, other);
  await assert.rejects(
    withProtection(hook, { protect: PROTECT }, async () => {}),
    /does not match publicKey/,
  );
});

test('identity factory runs once at startup and per handshake', async () => {
  const server = await createPair();
  const client = await createPair();
  const body = `let reads = 0;
  application.register('keys', { reads: async () => reads });
  application.setProtection({
    identity: async () => {
      reads++;
      return { publicKey, privateKey };
    },
    trusted: ['${client.fingerprint}'],
  });`;
  const hook = identityHook(body, server);
  await withProtection(hook, { protect: PROTECT }, async (port) => {
    const reads = async () => (await result(port, 'keys/reads')).result;
    assert.strictEqual(await reads(), 1);
    const metacom = await open(port, sealed(server, client));
    try {
      await metacom.load('shut');
      assert.strictEqual((await metacom.api.shut.who()).sealed, true);
      assert.strictEqual(await reads(), 2);
    } finally {
      metacom.close();
    }
  });
});

test('protection app - a signing hook is not probed', async () => {
  const server = await createPair();
  const other = await createPair();
  const client = await createPair();
  const body = `const signed = [];
  const key = await subtle.importKey(
    'pkcs8', decode('${other.pkcs8}'), algorithm, false, ['sign']);
  const sign = async (data) => {
    signed.push(node.buffer.Buffer.from(data).toString('latin1'));
    return subtle.sign(algorithm, key, data);
  };
  application.register('probe', { signed: async () => signed });
  application.setProtection({ identity: { publicKey, sign } });`;
  const hook = identityHook(body, server);
  await withProtection(hook, { protect: PROTECT }, async (port) => {
    const reply = await result(port, 'probe/signed');
    assert.deepStrictEqual(reply.result, []);
    const metacom = await open(port, sealed(server, client));
    try {
      await fails(metacom, 'EHANDSHAKE');
      const signed = (await result(port, 'probe/signed')).result;
      assert.strictEqual(signed.length, 1);
      assert.ok(signed[0].startsWith('metacom/1 responder'));
    } finally {
      metacom.close();
    }
  });
});

test('protection app - a public key that can not export fails', async () => {
  const server = await createPair();
  const body = `const closed = await subtle.importKey(
    'spki', decode('${server.spki}'), algorithm, false, ['verify']);
  application.setProtection({ identity: { publicKey: closed, privateKey } });`;
  const hook = identityHook(body, server);
  await assert.rejects(
    withProtection(hook, { protect: PROTECT }, async () => {}),
    /publicKey must be extractable/,
  );
});

// The session starts with the first sealed call of the connection
const establish = async (metacom) => {
  await metacom.load('shut', 'bnd', 'reg');
  return metacom.api.shut.ping();
};

const BIND_LABEL = 'chat.example/auth';
const BIND_BYTES = [0, 1, 2, 253, 254, 255];
const bytes = Uint8Array.from(BIND_BYTES);

// An API file and a registered method, each asked through the context and
// through the client of the context
const BINDERS = [
  ['bnd', 'export', 'context'],
  ['bnd', 'export', 'client'],
  ['reg', 'export', 'context'],
  ['reg', 'export', 'client'],
];

const sessionHook = (server, client) =>
  identityHook(
    `application.setProtection({
      identity: { publicKey, privateKey },
      trusted: ['${client.fingerprint}'],
    });`,
    server,
  );

test('protection app - handlers export the binding of a session', async () => {
  const server = await createPair();
  const client = await createPair();
  const hook = sessionHook(server, client);
  await withProtection(hook, { protect: PROTECT }, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await establish(metacom);
      assert.strictEqual(metacom.protection.endpoint.state, 'established');
      const bare = await metacom.exportBinding(BIND_LABEL);
      const full = await metacom.exportBinding(BIND_LABEL, bytes);
      const other = await metacom.exportBinding('chat.example/other', bytes);
      assert.strictEqual(full.length, 32);
      assert.notDeepStrictEqual(full, bare);
      assert.notDeepStrictEqual(full, other);
      for (const [unit, name, via] of BINDERS) {
        const method = metacom.api[unit][name];
        const label = BIND_LABEL;
        const first = await method({ label, bytes: BIND_BYTES, via });
        assert.deepStrictEqual(first.binding, Array.from(full), unit + via);
        // A Uint8Array created in the vm sandbox is accepted as the context
        assert.strictEqual(first.sandboxed, true, unit + via);
        const second = await method({ label, via });
        assert.deepStrictEqual(second.binding, Array.from(bare), unit + via);
        const empty = await method({ label, bytes: [], via });
        assert.deepStrictEqual(empty.binding, Array.from(bare), unit + via);
        const wrong = await method({ label: 'metacom/x', via });
        assert.strictEqual(wrong.error, 'TypeError', unit + via);
      }
    } finally {
      metacom.close();
    }
  });
});

test('protection app - another session binds differently', async () => {
  const server = await createPair();
  const client = await createPair();
  const hook = sessionHook(server, client);
  await withProtection(hook, { protect: PROTECT }, async (port) => {
    const seen = [];
    for (let i = 0; i < 2; i++) {
      const metacom = await open(port, sealed(server, client));
      try {
        await establish(metacom);
        const label = BIND_LABEL;
        const { binding } = await metacom.api.bnd.export({ label });
        const mine = await metacom.exportBinding(label);
        assert.deepStrictEqual(binding, Array.from(mine));
        seen.push(binding.join());
      } finally {
        metacom.close();
      }
    }
    assert.notStrictEqual(seen[0], seen[1]);
  });
});

const refusedBindings = async (port, metacom) => {
  const args = { label: BIND_LABEL, bytes: BIND_BYTES };
  for (const via of ['context', 'client']) {
    for (const unit of ['bnd', 'reg']) {
      const expected = { error: 'EPROTECTION' };
      const reply = await result(port, `${unit}/export`, { ...args, via });
      assert.deepStrictEqual(reply.result, expected, `${unit} ${via} http`);
      if (!metacom) continue;
      const method = metacom.api[unit].export;
      const wire = await method({ ...args, via });
      assert.deepStrictEqual(wire, expected, `${unit} ${via} ws`);
    }
  }
};

test('protection app - no session refuses the binding', async () => {
  const server = await createPair();
  const client = await createPair();
  // Without an identity the server answers a hello with unsupported
  await run(async (port) => {
    const plain = await open(port);
    try {
      await plain.load('bnd', 'reg');
      await refusedBindings(port, plain);
    } finally {
      plain.close();
    }
    const offered = await open(port, sealed(server, client));
    try {
      await assert.rejects(establish(offered), { code: 'EPROTECTION' });
      await refusedBindings(port, offered);
    } finally {
      offered.close();
    }
  });
});

test('protection app - session off refuses the binding', async () => {
  const server = await createPair();
  const client = await createPair();
  const hook = sessionHook(server, client);
  const section = { protect: PROTECT, session: 'off' };
  await withProtection(hook, section, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await assert.rejects(establish(metacom), { code: 'EPROTECTION' });
      await refusedBindings(port, metacom);
    } finally {
      metacom.close();
    }
  });
});

test('protection app - context.protection holds no binding', async () => {
  const server = await createPair();
  const client = await createPair();
  const hook = sessionHook(server, client);
  await withProtection(hook, { protect: PROTECT }, async (port) => {
    const metacom = await open(port, sealed(server, client));
    try {
      await establish(metacom);
      const { keys, protection } = await metacom.api.bnd.inspect();
      assert.ok(keys.includes('endpoint.state'));
      const named = keys.filter((key) => /exporter/i.test(key));
      assert.deepStrictEqual(named, []);
      // endpoint.binding names the transport binding, not an exported value
      assert.ok(['dtls', 'none'].includes(protection.endpoint.binding));
      const text = JSON.stringify(protection);
      const bare = await metacom.exportBinding(BIND_LABEL);
      const base64 = Buffer.from(bare).toString('base64');
      for (const value of [base64, Buffer.from(bare).toString('hex')]) {
        assert.ok(!text.includes(value));
      }
      assert.ok(!text.includes(bare.join(',')));
      assert.strictEqual(
        Object.hasOwn(metacom.protection.endpoint, 'exporter'),
        false,
      );
    } finally {
      metacom.close();
    }
  });
});
