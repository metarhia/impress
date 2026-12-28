'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const http2 = require('node:http2');
const net = require('node:net');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { text: readText } = require('node:stream/consumers');
const { listen, request, until } = require('./helpers/app.js');
const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { collectErrors, createHost, quiet } = require('./helpers/host.js');

// Paths of the files that lib/static.js opens, it takes the function at load
const opened = [];
const streams = [];
// Called with each path before it is opened
let onOpen = () => {};
const { createReadStream } = fs;
fs.createReadStream = (file, options) => {
  opened.push(file);
  onOpen(file);
  const readable = createReadStream(file, options);
  streams.push(readable);
  return readable;
};
const { Static } = require('../lib/static.js');

const application = createHost();

const closed = (readable) =>
  new Promise((resolve) => {
    readable.once('close', resolve);
  });

// Serves the files over HTTP, those over 10 bytes are read from the disk
const withFiles = async (files, run, source) => {
  const dir = await makeDir();
  const config = { cache: { maxFileSize: '10 b' } };
  const { errors, console } = collectErrors();
  const place = new Static(
    'static',
    createHost({ path: dir, config, console }),
  );
  const server = http.createServer((req, res) => {
    place.serve(req.url, req, res, source);
  });
  try {
    await writeFiles(dir, files);
    await place.load();
    const port = await listen(server);
    const get = (url, headers = {}, method = 'GET') =>
      request(port, { path: url, headers, method });
    await run(get, place, errors, port, server);
  } finally {
    server.closeAllConnections();
    server.close();
    await removeDir(dir);
  }
};

test('lib/static load - should load static files correctly', async () => {
  const cache = new Static('lib', application);
  assert.strictEqual(cache.files instanceof Map, true);
  assert.strictEqual(cache.files.size, 0);
  assert.strictEqual(cache.maxFileSize, -1);
  assert.strictEqual(cache.get('/example/add.js'), undefined);

  await cache.load();
  assert.strictEqual(cache.files.size, 13);
  const file = cache.get('/example/add.js');
  assert.strictEqual(file.data instanceof Buffer, true);
  assert.strictEqual(file.data.length, 158);
  assert.strictEqual(cache.get('/example/unknown.js'), undefined);
  assert.strictEqual(cache.maxFileSize, 10000000);
});

const ABORTED = 'lib/static - an aborted download closes its file';
test(ABORTED, { timeout: 5000 }, async () => {
  const host = createHost({ console: quiet });
  const files = new Static('lib', host);
  const req = { socket: new PassThrough(), url: '/file', method: 'GET' };
  const res = new PassThrough();
  res.writeHead = () => {};
  const readable = fs.createReadStream(__filename);
  files.write(req, res, readable, 200);
  await once(readable, 'open');
  res.destroy();
  await closed(readable);
  assert.strictEqual(readable.destroyed, true);
});

test('lib/static - never serves files outside its directory', async () => {
  const files = {
    'static/file.txt': 'a file read from the disk',
    'static-private/secret.txt': 'secret',
    'package.json': '{}',
  };
  await withFiles(files, async (get) => {
    const urls = [
      '/../static-private/secret.txt',
      '/any/../../static-private/secret.txt',
      '/..\\static-private\\secret.txt',
      '/../package.json',
      '/..',
    ];
    for (const url of urls) {
      const { status, text } = await get(url);
      assert.strictEqual(status, 404, url);
      assert.ok(!text.includes('secret'), url);
    }
    const found = await get('/any/../file.txt');
    assert.strictEqual(found.status, 200);
    assert.strictEqual(found.text, files['static/file.txt']);
  });
});

const DIGITS = '0123456789abcdef';

const RANGES = [
  { range: 'bytes=0-0', text: '0', header: 'bytes 0-0/16' },
  { range: 'bytes=2-4', text: '234', header: 'bytes 2-4/16' },
  { range: 'bytes=14-', text: 'ef', header: 'bytes 14-15/16' },
  { range: 'bytes=14-99', text: 'ef', header: 'bytes 14-15/16' },
  { range: 'bytes=-2', text: 'ef', header: 'bytes 14-15/16' },
  { range: 'bytes=-99', text: DIGITS, header: 'bytes 0-15/16' },
];

test('lib/static - answers byte ranges', async () => {
  await withFiles({ 'static/file.txt': DIGITS }, async (get) => {
    for (const { range, text, header } of RANGES) {
      const res = await get('/file.txt', { range });
      assert.strictEqual(res.status, 206, range);
      assert.strictEqual(res.text, text, range);
      assert.strictEqual(res.headers['content-range'], header);
      assert.strictEqual(res.headers['content-length'], `${text.length}`);
      assert.strictEqual(res.headers['content-type'], 'text/plain');
    }
    for (const range of ['bytes=16-', 'bytes=4-2', 'bytes=-0']) {
      const res = await get('/file.txt', { range });
      assert.strictEqual(res.status, 416, range);
    }
    for (const range of ['bytes=abc', 'bytes=0-1,4-5', 'items=0-1']) {
      const whole = await get('/file.txt', { range });
      assert.strictEqual(whole.status, 200, range);
      assert.strictEqual(whole.text, DIGITS, range);
      assert.strictEqual(whole.headers['content-range'], undefined);
    }
  });
});

test('lib/static - answers HEAD without reading the file', async () => {
  const files = { 'static/file.txt': DIGITS, 'static/small.txt': 'small' };
  await withFiles(files, async (get) => {
    opened.length = 0;
    const cases = [
      ['/file.txt', {}, 200, '16'],
      ['/file.txt', { range: 'bytes=2-4' }, 200, '16'],
      ['/file.txt', { range: 'bytes=99-' }, 200, '16'],
      ['/small.txt', {}, 200, '5'],
    ];
    for (const [url, headers, status, length] of cases) {
      const res = await get(url, headers, 'HEAD');
      assert.strictEqual(res.status, status);
      assert.strictEqual(res.headers['content-length'], length);
      assert.strictEqual(res.headers['content-type'], 'text/plain');
      assert.strictEqual(res.headers['content-range'], undefined);
      assert.strictEqual(res.text, '');
    }
    assert.strictEqual((await get('/none', {}, 'HEAD')).status, 404);
    assert.deepStrictEqual(opened, []);
  });
});

test('lib/static - other methods than GET and HEAD get 405', async () => {
  const files = { 'static/file.txt': DIGITS, 'static/.virtual.html': 'page' };
  await withFiles(files, async (get) => {
    opened.length = 0;
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      for (const url of ['/file.txt', '/any/route']) {
        const res = await get(url, {}, method);
        assert.strictEqual(res.status, 405, method);
        assert.strictEqual(res.headers.allow, 'GET, HEAD');
      }
    }
    assert.deepStrictEqual(opened, []);
  });
});

test('lib/static - answers pages over the cache limit', async () => {
  const files = {
    'static/.404.html': 'custom page for a missing file',
    'static/app/.virtual.html': 'virtual page of the application',
    'static/docs/index.html': 'index page of the folder',
  };
  await withFiles(files, async (get) => {
    const missing = await get('/missing');
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(missing.text, files['static/.404.html']);
    const virtual = await get('/app/any/route');
    assert.strictEqual(virtual.status, 200);
    assert.strictEqual(virtual.text, files['static/app/.virtual.html']);
    const index = await get('/docs/');
    assert.strictEqual(index.status, 200);
    assert.strictEqual(index.text, files['static/docs/index.html']);
  });
});

test('lib/static - a missing file gets the page of its directory', async () => {
  const files = {
    'static/.404.html': 'page of the root',
    'static/docs/.404.html': 'page of docs',
    'static/docs/.hidden': 'hidden',
    'static/docs/sub/file.txt': 'file',
  };
  await withFiles(files, async (get) => {
    const urls = ['/docs/none', '/docs/none/', '/docs/sub/none'];
    for (const url of [...urls, '/docs/.hidden']) {
      const { status, text } = await get(url);
      assert.strictEqual(status, 404, url);
      assert.strictEqual(text, files['static/docs/.404.html'], url);
    }
    for (const url of ['/none', '/other/none', '/other/none/']) {
      const { status, text } = await get(url);
      assert.strictEqual(status, 404, url);
      assert.strictEqual(text, files['static/.404.html'], url);
    }
  });
});

const READ_ERROR = 'lib/static - a read error closes the connection';
test(READ_ERROR, { timeout: 5000 }, async () => {
  const { errors, console } = collectErrors();
  const host = createHost({ console });
  const files = new Static('lib', host);
  const req = { socket: new PassThrough(), url: '/file', method: 'GET' };
  const res = new PassThrough();
  res.writeHead = () => {};
  res.on('error', () => {});
  files.write(req, res, fs.createReadStream('/no/such/file'), 200);
  await closed(req.socket);
  assert.strictEqual(req.socket.destroyed, true);
  assert.match(errors[0], /ENOENT/);
});

test('lib/static - forgets the files of a moved directory', async () => {
  const files = { 'static/a/b/file.txt': 'file', 'static/ab.txt': 'other' };
  await withFiles(files, async (get, place) => {
    const dir = path.join(place.path, 'a');
    await fsp.rename(dir, `${place.path}-moved`);
    place.delete(dir);
    const moved = await get('/a/b/file.txt');
    assert.strictEqual(moved.status, 404);
    const other = await get('/ab.txt');
    assert.strictEqual(other.text, 'other');
  });
});

test('lib/static - answers ranges of files kept in memory', async () => {
  const files = { 'static/small.txt': '0123456789' };
  await withFiles(files, async (get, place) => {
    assert.ok(place.get('/small.txt').data);
    const part = await get('/small.txt', { range: 'bytes=2-4' });
    assert.strictEqual(part.status, 206);
    assert.strictEqual(part.text, '234');
    assert.strictEqual(part.headers['content-range'], 'bytes 2-4/10');
    assert.strictEqual(part.headers['content-length'], '3');
    const whole = await get('/small.txt');
    assert.strictEqual(whole.status, 200);
    assert.strictEqual(whole.text, files['static/small.txt']);
    assert.strictEqual(whole.headers['accept-ranges'], 'bytes');
    const outside = await get('/small.txt', { range: 'bytes=10-' });
    assert.strictEqual(outside.status, 416);
  });
});

test('lib/static - decodes the names of files', async () => {
  const files = {
    'static/a b.txt': 'small',
    'static/large name.txt': 'read from the disk',
    'static/файл.txt': 'cyrillic',
  };
  await withFiles(files, async (get) => {
    const small = await get('/a%20b.txt');
    assert.strictEqual(small.status, 200);
    assert.strictEqual(small.text, 'small');
    const large = await get('/large%20name.txt?v=1');
    assert.strictEqual(large.status, 200);
    assert.strictEqual(large.text, files['static/large name.txt']);
    const named = await get(`/${encodeURIComponent('файл')}.txt`);
    assert.strictEqual(named.text, 'cyrillic');
  });
});

test('lib/static - a broken encoding is answered 400', async () => {
  await withFiles({ 'static/file.txt': 'file' }, async (get) => {
    for (const url of ['/%E0%A4%A', '/%', '/file%ZZ.txt']) {
      const { status } = await get(url);
      assert.strictEqual(status, 400, url);
    }
  });
});

test('lib/static - encoded dots never leave the directory', async () => {
  const files = {
    'static/file.txt': 'a file read from the disk',
    'static-private/secret.txt': 'secret',
    'package.json': '{}',
  };
  await withFiles(files, async (get) => {
    const urls = [
      '/%2e%2e/static-private/secret.txt',
      '/%2E%2E%2Fstatic-private%2Fsecret.txt',
      '/any/%2e%2e/%2e%2e/package.json',
      '/%2e%2e%5cstatic-private%5csecret.txt',
    ];
    for (const url of urls) {
      const { status, text } = await get(url);
      assert.strictEqual(status, 404, url);
      assert.ok(!text.includes('secret'), url);
    }
    const found = await get('/any/%2e%2e/file.txt');
    assert.strictEqual(found.text, files['static/file.txt']);
  });
});

test('lib/static - an empty file is served', async () => {
  const files = { 'static/empty.txt': '' };
  await withFiles(files, async (get) => {
    const whole = await get('/empty.txt');
    assert.strictEqual(whole.status, 200);
    assert.strictEqual(whole.text, '');
    assert.strictEqual(whole.headers['content-length'], '0');
    const part = await get('/empty.txt', { range: 'bytes=0-' });
    assert.strictEqual(part.status, 416);
  });
});

test('lib/static - an unknown type is not a page', async () => {
  const files = {
    'static/notes.md': '<b>small</b>',
    'static/LICENSE': 'a text read from the disk',
    'static/x.constructor': 'inherited',
    'static/docs.v1/index.html': 'index',
    'static/photo.jpeg': 'jpeg',
  };
  const types = {
    '/notes.md': 'application/octet-stream',
    '/LICENSE': 'application/octet-stream',
    '/x.constructor': 'application/octet-stream',
    '/docs.v1/': 'text/html',
    '/photo.jpeg': 'image/jpeg',
    '/none.md': 'text/html',
    '/%ZZ': 'text/html',
  };
  await withFiles(files, async (get) => {
    for (const url of Object.keys(types)) {
      const { headers } = await get(url);
      assert.strictEqual(headers['content-type'], types[url], url);
      assert.strictEqual(headers['x-content-type-options'], 'nosniff', url);
    }
  });
});

test('lib/static - only pages of dot files are served', async () => {
  const files = {
    'static/.env': 'KEY=1',
    'static/.large': 'a secret over the cache limit',
    'static/.git/config': 'secret',
    'static/app/.keys/a.txt': 'secret',
    'static/.git/.404.html': 'secret',
    'static/.404.html': 'none',
    'static/.404.html.bak': 'secret',
    'static/chat/.virtual.html': 'page over the cache limit',
    'static/.well-known/any/token': 'token',
    'static/.well-known/.key': 'secret',
    'static/file.txt': DIGITS,
  };
  await withFiles(files, async (get, place) => {
    const hidden = [
      '/.env',
      '/.large',
      '/.git/config',
      '/app/.keys/a.txt',
      '/any/../.large',
      '/any/%2e%2e/%2elarge',
      '/.well-known/.key',
      '/.git/.404.html',
      '/.404.html.bak',
      '/.404.html/',
      '/.500.html',
    ];
    for (const url of hidden) {
      const { status, text } = await get(url);
      assert.strictEqual(status, 404, url);
      assert.strictEqual(text, 'none', url);
    }
    assert.strictEqual(place.get('/.env'), undefined);
    for (const url of ['/.404.html', '/chat/.virtual.html']) {
      const { status, headers, text } = await get(url);
      assert.strictEqual(status, 200, url);
      assert.strictEqual(headers['content-type'], 'text/html', url);
      assert.strictEqual(text, files[`static${url}`], url);
    }
    assert.strictEqual((await get('/.well-known/any/token')).text, 'token');
    assert.strictEqual((await get('/file.txt')).text, DIGITS);
  });
});

test('lib/static - reads size and content of a file together', async () => {
  const files = { 'static/file.txt': DIGITS, 'static/.404.html': 'none' };
  await withFiles(files, async (get, place) => {
    const file = path.join(place.path, 'file.txt');
    // No watcher reports these changes
    for (const text of [DIGITS.repeat(4), '0123456789ab', 'abc', '']) {
      await fsp.writeFile(file, text);
      const { status, headers, text: body } = await get('/file.txt');
      assert.strictEqual(status, 200);
      assert.strictEqual(headers['content-length'], `${text.length}`);
      assert.strictEqual(body, text);
    }
    await fsp.rm(file);
    const gone = await get('/file.txt');
    assert.strictEqual(gone.status, 404);
    assert.strictEqual(gone.text, 'none');
  });
});

test('lib/static - a client that is gone leaves no open file', async () => {
  await withFiles({ 'static/file.txt': DIGITS }, async (get, place, errors) => {
    streams.length = 0;
    const server = http.createServer((req, res) => {
      place.serve(req.url, req, res);
      // Before the file is found
      res.destroy();
    });
    const port = await listen(server);
    try {
      for (const headers of [{}, { range: 'bytes=2-4' }]) {
        await assert.rejects(request(port, { path: '/file.txt', headers }));
      }
      const areClosed = (count) => () =>
        streams.length === count && streams.every((file) => file.closed);
      assert.ok(await until(areClosed(2), 2000, 10));
      // Nobody waits for the error of a file that can not be opened
      onOpen = (name) => fs.rmSync(name);
      await assert.rejects(request(port, { path: '/file.txt' }));
      assert.ok(await until(areClosed(3), 2000, 10));
      assert.deepStrictEqual(errors, []);
    } finally {
      onOpen = () => {};
      for (const readable of streams) readable.destroy();
      server.close();
    }
  });
});

const TAKEN = 'lib/static - a connection taken over leaves no open file';
test(TAKEN, { timeout: 5000 }, async () => {
  const files = { 'static/large.txt': DIGITS.repeat(65536) };
  await withFiles(files, async (get, place, errors, port, server) => {
    // The socket of an upgrade lives on, without a listener CONNECT ends it
    server.on('upgrade', (req, socket) => socket.on('error', () => {}));
    const last = [
      'CONNECT a:1 HTTP/1.1\r\nHost: a\r\n\r\n',
      'GET / HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: a\r\n\r\n',
    ];
    const get3 = 'GET /large.txt HTTP/1.1\r\nHost: a\r\n\r\n'.repeat(3);
    try {
      for (const request of last) {
        streams.length = 0;
        const socket = net.connect(port, '127.0.0.1');
        socket.on('error', () => {});
        socket.write(get3 + request);
        assert.ok(await until(() => streams.length === 3, 2000, 10));
        socket.destroy();
        const areClosed = () => streams.every((file) => file.closed);
        assert.ok(await until(areClosed, 2000, 10), request);
      }
      assert.deepStrictEqual(errors, []);
    } finally {
      for (const readable of streams) readable.destroy();
    }
  });
});

const CUT = 'lib/static - a file cut during its download ends the connection';
test(CUT, { timeout: 5000 }, async () => {
  const files = { 'static/file.txt': DIGITS, 'static/small.txt': 'small' };
  const cut = async (get, place, errors, port, server) => {
    const file = path.join(place.path, 'file.txt');
    // An error of the socket is logged by the Listener too
    server.on('clientError', (error) => errors.push(error.message));
    onOpen = (name) => fs.truncateSync(name, 12);
    for (const range of ['', 'Range: bytes=2-13\r\n']) {
      await fsp.writeFile(file, DIGITS);
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.write(`GET /file.txt HTTP/1.1\r\nHost: a\r\n${range}\r\n`);
      socket.write('GET /small.txt HTTP/1.1\r\nHost: a\r\n\r\n');
      const reply = await readText(socket);
      assert.strictEqual(reply.split('HTTP/1.1 ').length, 2, reply);
      assert.ok(!reply.includes('small'), reply);
    }
    assert.strictEqual(errors.length, 2);
    assert.match(errors[0], /file\.txt/);
  };
  try {
    await withFiles(files, cut);
  } finally {
    onOpen = () => {};
  }
});

const CUT_WAITING = 'lib/static - a cut file ends a connection it waits for';
test(CUT_WAITING, { timeout: 5000 }, async () => {
  const cut = async (get, place, errors, port, server) => {
    const held = [];
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      if (req.url === '/held') held.push(res);
      else place.serve(req.url, req, res);
    });
    onOpen = (name) => fs.truncateSync(name, 12);
    // The parser of HTTP/1 takes any version
    for (const version of ['1.1', '2.0']) {
      errors.length = 0;
      await fsp.writeFile(path.join(place.path, 'file.txt'), DIGITS);
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.resume();
      const head = 'Host: a\r\nConnection: keep-alive\r\n\r\n';
      socket.write(`GET /held HTTP/1.1\r\n${head}`);
      socket.write(`GET /file.txt HTTP/${version}\r\n${head}`);
      try {
        assert.ok(await until(() => errors.length > 0, 2000, 10), version);
        // Now it is the turn of the reply with the file
        held.pop().end('held');
        assert.ok(await until(() => socket.closed, 2000, 10), version);
        assert.strictEqual(errors.length, 1);
        assert.match(errors[0], /file\.txt was cut/);
      } finally {
        socket.destroy();
      }
    }
  };
  try {
    await withFiles({ 'static/file.txt': DIGITS }, cut);
  } finally {
    onOpen = () => {};
  }
});

// Opens a client of HTTP/2 to a server of the place
const withH2 = async (place, run) => {
  const accepted = [];
  const server = http2.createServer((req, res) => {
    accepted.push(req.stream);
    place.serve(req.url, req, res);
  });
  const port = await listen(server);
  const client = http2.connect(`http://127.0.0.1:${port}`);
  try {
    await run((url) => client.request({ ':path': url }), accepted);
  } finally {
    for (const item of accepted) item.destroy();
    client.destroy();
    server.close();
  }
};

const H2_CUT = 'lib/static - a cut file resets HTTP/2, a cancel is no error';
test(H2_CUT, { timeout: 5000 }, async () => {
  const files = {
    'static/file.txt': DIGITS,
    'static/large.txt': DIGITS.repeat(65536),
  };
  const check = async (get, place, errors) => {
    await withH2(place, async (open) => {
      streams.length = 0;
      const cancelled = open('/large.txt');
      await once(cancelled, 'response');
      cancelled.close(http2.constants.NGHTTP2_CANCEL);
      assert.ok(await until(() => streams[0].closed, 2000, 10));
      assert.strictEqual(streams[0].readableEnded, false);
      // The whole reply comes after the server has handled the cancel
      assert.strictEqual(await readText(open('/file.txt')), DIGITS);
      assert.deepStrictEqual(errors, []);
      onOpen = (name) => fs.truncateSync(name, 12);
      const cut = open('/file.txt');
      cut.resume();
      const [error] = await once(cut, 'error').catch((reason) => [reason]);
      assert.match(error.message, /INTERNAL_ERROR/);
      assert.strictEqual(errors.length, 1);
      assert.match(errors[0], /file\.txt was cut/);
    });
  };
  try {
    await withFiles(files, check);
  } finally {
    onOpen = () => {};
  }
});

const H2_RESET = 'lib/static - HTTP/2 lets go a reply reset without an error';
test(H2_RESET, { timeout: 5000 }, async () => {
  const large = DIGITS.repeat(65536);
  const files = { 'static/large.txt': large, 'static/.404.html': large };
  await withFiles(files, async (get, place) => {
    await withH2(place, async (open, accepted) => {
      streams.length = 0;
      const { NGHTTP2_NO_ERROR } = http2.constants;
      // Read from the disk, from memory, and reset before the file is found
      for (const url of ['/large.txt', '/none']) {
        const reset = open(url);
        await once(reset, 'response');
        reset.close(NGHTTP2_NO_ERROR);
      }
      // A client can take back a request that it has not sent yet
      const early = open('/large.txt');
      early.close(NGHTTP2_NO_ERROR);
      await once(early, 'close');
      const areGone = () =>
        accepted.length >= 2 && accepted.every((item) => item.destroyed);
      assert.ok(await until(areGone, 2000, 10));
      assert.ok(await until(() => streams.every((file) => file.closed), 2000));
      assert.ok(streams.length > 0);
      assert.strictEqual(await readText(open('/large.txt')), large);
    });
  });
});

// Reads a reply with a pause after every part, resolves with its length
const readSlowly = (port, url, part, pauseMs) =>
  new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let received = 0;
    let next = part;
    socket.on('error', () => {});
    socket.on('close', () => resolve(received));
    socket.on('data', (chunk) => {
      received += chunk.length;
      if (received < next) return;
      next += part;
      socket.pause();
      setTimeout(() => socket.resume(), pauseMs);
    });
    socket.write(`GET ${url} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`);
  });

const STALLED = 'lib/static - a download that nobody takes is ended';
test(STALLED, { timeout: 20000 }, async () => {
  const size = 64 * 1024 * 1024;
  const files = { 'static/large.txt': DIGITS.repeat(65536) };
  await withFiles(files, async (get, place, errors, port, server) => {
    place.sendTimeout = 400;
    // More than the buffers of a connection hold
    await fsp.truncate(path.join(place.path, 'large.txt'), size);
    const sockets = [];
    server.on('connection', (socket) => sockets.push(socket));
    streams.length = 0;
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.pause();
    socket.write('GET /large.txt HTTP/1.1\r\nHost: a\r\n\r\n'.repeat(3));
    try {
      const areClosed = (count) => () =>
        streams.length === count && streams.every((file) => file.closed);
      assert.ok(await until(areClosed(3), 5000, 20));
      assert.strictEqual(sockets[0].destroyed, true);
      // A reader that is slow, but goes on, gets the whole file
      const received = await readSlowly(port, '/large.txt', size / 8, 100);
      assert.ok(received > size, `${received}`);
      await withH2(place, async (open, accepted) => {
        streams.length = 0;
        const stalled = open('/large.txt');
        stalled.on('error', () => {});
        await once(stalled, 'response');
        assert.ok(await until(areClosed(1), 5000, 20));
        assert.strictEqual(accepted[0].destroyed, true);
      });
      assert.deepStrictEqual(errors, []);
    } finally {
      socket.destroy();
      for (const readable of streams) readable.destroy();
    }
  });
});

const PIPELINE = 'lib/static - few replies wait on a connection of HTTP/1';
test(PIPELINE, { timeout: 5000 }, async () => {
  const files = { 'static/file.txt': DIGITS, 'static/small.txt': 'small' };
  const source = '192.0.2.1';
  const run = async (get, place, errors, port) => {
    streams.length = 0;
    const ask = async (urls, version = '1.1') => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      const requests = urls.map((url, index) => {
        const connection = index === urls.length - 1 ? 'close' : 'keep-alive';
        const headers = `Host: a\r\nConnection: ${connection}`;
        return `GET ${url} HTTP/${version}\r\n${headers}\r\n\r\n`;
      });
      socket.write(requests.join(''));
      const reply = await readText(socket);
      return reply.split('HTTP/1.1 200').length - 1;
    };
    const full = new Array(16).fill('/file.txt');
    assert.strictEqual(await ask(full), 16);
    assert.deepStrictEqual(errors, []);
    // Files from memory count too, but one line tells of all that is refused
    const served = await ask([...full, '/small.txt', '/file.txt']);
    assert.ok(served < 16, `${served}`);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].startsWith(`${source}\t`), errors[0]);
    // The parser of HTTP/1 takes any version, the connection stays the same
    await ask([...full, '/file.txt'], '2.0');
    assert.strictEqual(errors.length, 2);
    const areClosed = () =>
      streams.length === 48 && streams.every((file) => file.closed);
    assert.ok(await until(areClosed, 2000, 10));
  };
  await withFiles(files, run, source);
});

test('lib/static - a reply that was sent does not count', async () => {
  const files = { 'static/file.txt': DIGITS };
  await withFiles(files, async (get, place, errors, port, server) => {
    place.maxPipelined = 2;
    let connections = 0;
    server.on('connection', () => connections++);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (let i = 0; i < 5; i++) {
        const reply = await request(port, { path: '/file.txt', agent });
        assert.strictEqual(reply.text, DIGITS);
      }
      assert.strictEqual(connections, 1);
    } finally {
      agent.destroy();
    }
    // Streams of HTTP/2 have a limit of their own
    await withH2(place, async (open) => {
      const texts = [1, 2, 3].map(() => readText(open('/file.txt')));
      const expected = [DIGITS, DIGITS, DIGITS];
      assert.deepStrictEqual(await Promise.all(texts), expected);
    });
  });
});

test('lib/static - logs the visitor named by the server', async () => {
  const source = '2001:db8::1';
  const lines = [];
  const run = async (get, place) => {
    place.application.console.debug = (message) => lines.push(message);
    await get('/file.txt');
    await get('/missing');
    await get('/file.txt', { Range: 'bytes=2-3' });
  };
  await withFiles({ 'static/file.txt': DIGITS }, run, source);
  assert.deepStrictEqual(lines, [
    `${source}\tGET\t/file.txt\t200`,
    `${source}\tGET\t/missing\t404`,
    `${source}\tGET\t/file.txt\t206`,
  ]);
});

test('lib/static - a request leaves one line in the log', async () => {
  const lines = [];
  await withFiles({ 'static/file.txt': DIGITS }, async (get, place) => {
    place.application.console.debug = (message) => lines.push(message);
    await withH2(place, async (open) => {
      // HTTP/2 lets bytes over 0x7f pass, 0x9b begins a terminal code
      const url = `/a\x9b2J\x85${'x'.repeat(5000)}`;
      assert.match(await readText(open(url)), /404/);
    });
    await get('/file.txt?v=1');
  });
  const fields = lines[0].split('\t');
  assert.strictEqual(fields.length, 4);
  assert.ok(fields[2].startsWith('/a\\u{9b}2J\\u{85}xxx'), fields[2]);
  assert.ok(fields[2].length < 1100, `${fields[2].length}`);
  assert.strictEqual(lines[1], '127.0.0.1\tGET\t/file.txt?v=1\t200');
});

const linked = { skip: process.platform === 'win32' };
test('lib/static - checks a link that replaced a file', linked, async () => {
  const files = {
    'private/large.txt': 'a secret over the cache limit',
    'static/file.txt': DIGITS,
  };
  await withFiles(files, async (get, place) => {
    const file = path.join(place.path, 'file.txt');
    await fsp.rm(file);
    await fsp.symlink('../private/large.txt', file);
    for (const headers of [{}, { range: 'bytes=0-3' }]) {
      const { status, text } = await get('/file.txt', headers);
      assert.strictEqual(status, 404);
      assert.ok(!text.includes('sec'), text);
    }
  });
});

test('lib/static - a link never leads outside', linked, async () => {
  const files = {
    'private/key.txt': 'key',
    'private/large.txt': 'a secret over the cache limit',
    'static/real/file.txt': 'file',
    'static/.releases/42/file.txt': 'file',
  };
  await withFiles(files, async (get, place) => {
    const link = (target, name) =>
      fsp.symlink(path.join(place.path, target), path.join(place.path, name));
    await link('../private', 'folder');
    await link('../private/key.txt', 'key.txt');
    await link('../private/large.txt', 'large.txt');
    await link('real', 'inside');
    await link('real/file.txt', 'alias.txt');
    await link('.releases/42', 'current');
    await assert.rejects(place.load(), /broken files: 2/);
    const outside = ['folder/key.txt', 'folder/large.txt', 'key.txt'];
    for (const name of [...outside, 'large.txt']) {
      assert.strictEqual((await get(`/${name}`)).status, 404, name);
    }
    for (const name of ['inside/file.txt', 'alias.txt', 'current/file.txt']) {
      assert.strictEqual((await get(`/${name}`)).text, 'file', name);
    }
  });
});
