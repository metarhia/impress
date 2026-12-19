'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { request } = require('./helpers/app.js');
const { createHost } = require('./helpers/host.js');
const { Static } = require('../lib/static.js');

const application = createHost();

const closed = (readable) =>
  new Promise((resolve) => {
    readable.once('close', resolve);
  });

// Serves the files over HTTP, those over 10 bytes are read from the disk
const withFiles = async (files, run) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-static-'));
  const config = { cache: { maxFileSize: '10 b' } };
  const console = { debug() {}, error() {} };
  const place = new Static(
    'static',
    createHost({ path: dir, config, console }),
  );
  const server = http.createServer((req, res) => {
    place.serve(req.url, req, res);
  });
  try {
    for (const name of Object.keys(files)) {
      const file = path.join(dir, name);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, files[name]);
    }
    await place.load();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const get = (url, headers = {}) => request(port, { path: url, headers });
    await run(get, place);
  } finally {
    server.closeAllConnections();
    server.close();
    await fsp.rm(dir, { recursive: true, force: true });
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
  const host = createHost({ console: { debug() {} } });
  const files = new Static('lib', host);
  const req = { socket: {}, url: '/file', method: 'GET' };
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
    const ignored = await get('/file.txt', { range: 'bytes=abc' });
    assert.strictEqual(ignored.status, 200);
    assert.strictEqual(ignored.text, DIGITS);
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

test('lib/static - a read error closes the connection', async () => {
  const errors = [];
  const error = (message) => errors.push(message);
  const host = createHost({ console: { debug() {}, error } });
  const files = new Static('lib', host);
  const req = { socket: {}, url: '/file', method: 'GET' };
  const res = new PassThrough();
  res.writeHead = () => {};
  res.on('error', () => {});
  files.write(req, res, fs.createReadStream('/no/such/file'), 200);
  await closed(res);
  assert.strictEqual(res.destroyed, true);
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
