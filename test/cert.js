'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { createHost, quiet } = require('./helpers/host.js');
const { Cert } = require('../lib/cert.js');

const WIN = process.platform === 'win32';

const root = process.cwd();

const certPath = path.join(root, 'test/cert/default/');
cp.execSync(`${certPath}generate.sh`);

const application = createHost({ console: quiet });

test('lib/cert - should load certificates correctly', async () => {
  if (WIN) return;

  let cert = new Cert('cert', application);
  await cert.load();
  assert.deepStrictEqual([...cert.loaded.keys()], ['default']);
  assert.strictEqual(cert.domains.size, 7);

  const selfPem = path.join(certPath, 'self.pem');
  const keyPem = path.join(certPath, 'key.pem');
  fs.copyFileSync(selfPem, keyPem);
  cert = new Cert('cert', application);
  await cert.load();
  assert.strictEqual(cert.loaded.size, 0);
  assert.strictEqual(cert.domains.size, 0);
});

test('lib/cert - exact name wins over a wildcard', () => {
  const cert = new Cert('cert', application);
  const exact = { creds: { name: 'exact' } };
  const wild = { creds: { name: 'wild' } };
  const rooted = { creds: { name: 'rooted' } };
  cert.domains.set('*.example.com', wild);
  cert.domains.set('.example.com', rooted);
  cert.domains.set('api.example.com', exact);
  assert.strictEqual(cert.contextFor('api.example.com'), exact);
  assert.strictEqual(cert.contextFor('API.EXAMPLE.COM.'), exact);
  assert.strictEqual(cert.contextFor('www.example.com'), wild);
  assert.strictEqual(cert.contextFor('a.b.example.com'), rooted);
  assert.strictEqual(cert.contextFor('example.com'), rooted);
  assert.strictEqual(cert.contextFor('notexample.com'), null);
});

test('lib/cert - a late read cannot bring back a removed name', async () => {
  const cert = new Cert('cert', application);
  const pending = Promise.withResolvers();
  const file = path.join(cert.path, 'a', 'cert.pem');
  let reads = 0;
  cert.read = (folder) => {
    if (folder === 'b') return { domains: ['b.test'], context: {} };
    return ++reads === 1 ? pending.promise : null;
  };
  cert.create = (files) => files;
  const change = cert.change(file);
  const removal = cert.delete(file);
  await cert.update('b');
  assert.ok(cert.contextFor('b.test'));
  const started = reads;
  pending.resolve({ domains: ['a.test'], context: {} });
  await Promise.all([change, removal]);
  assert.strictEqual(cert.contextFor('a.test'), null);
  assert.strictEqual(started, 1);
  assert.strictEqual(reads, 2);
});

const KEY_ARGS = '-newkey rsa:2048 -nodes -days 1';

const writeCert = (dir, names) => {
  fs.mkdirSync(dir, { recursive: true });
  const alt = names.map((name) => `DNS:${name}`).join(',');
  const args = `-keyout key.pem -out cert.pem -subj /CN=${names[0]}`;
  const command = `openssl req -x509 ${KEY_ARGS} ${args}`;
  const options = { cwd: dir, stdio: 'ignore' };
  cp.execSync(`${command} -addext subjectAltName=${alt}`, options);
};

test('lib/cert - stops serving replaced and removed names', async () => {
  if (WIN) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impress-cert-'));
  const folder = (name) => path.join(dir, 'cert', name);
  const file = (name) => path.join(folder(name), 'cert.pem');
  try {
    writeCert(folder('a'), ['a.test', 'shared.test']);
    writeCert(folder('b'), ['b.test', 'shared.test']);
    writeCert(folder('c'), ['c.test']);
    const host = createHost({ path: dir, console: { ...quiet, log() {} } });
    const cert = new Cert('cert', host);
    await cert.load();
    const first = cert.contextFor('a.test');
    const second = cert.contextFor('b.test');
    assert.strictEqual(cert.contextFor('shared.test'), second);

    writeCert(folder('a'), ['new.test', 'shared.test']);
    await cert.change(file('a'));
    assert.strictEqual(cert.contextFor('a.test'), null);
    assert.notStrictEqual(cert.contextFor('new.test'), null);
    assert.notStrictEqual(cert.contextFor('new.test'), first);
    assert.strictEqual(cert.contextFor('shared.test'), second);

    fs.rmSync(file('b'));
    await cert.delete(file('b'));
    assert.strictEqual(cert.contextFor('b.test'), null);
    const renewed = cert.contextFor('new.test');
    assert.strictEqual(cert.contextFor('shared.test'), renewed);

    fs.rmSync(folder('c'), { recursive: true });
    await cert.delete(folder('c'));
    assert.strictEqual(cert.contextFor('c.test'), null);
    assert.deepStrictEqual([...cert.loaded.keys()], ['a']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lib/cert - unusable files keep the old certificate', async () => {
  if (WIN) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impress-cert-'));
  const folder = path.join(dir, 'cert', 'a');
  const keyFile = path.join(folder, 'key.pem');
  const certFile = path.join(folder, 'cert.pem');
  const errors = [];
  const error = (text) => errors.push(text);
  try {
    writeCert(folder, ['a.test']);
    const host = createHost({ path: dir, console: { ...quiet, error } });
    const cert = new Cert('cert', host);
    await cert.load();
    const first = cert.contextFor('a.test');
    assert.notStrictEqual(first, null);

    // A key renewed before its certificate does not match it
    const options = { cwd: folder, stdio: 'ignore' };
    cp.execSync('openssl genrsa -out key.pem 2048', options);
    await cert.change(keyFile);
    assert.strictEqual(cert.contextFor('a.test'), first);
    assert.strictEqual(errors.length, 1);

    writeCert(folder, ['a.test']);
    await cert.change(certFile);
    const renewed = cert.contextFor('a.test');
    assert.notStrictEqual(renewed, null);
    assert.notStrictEqual(renewed, first);

    fs.writeFileSync(certFile, 'damaged');
    await cert.change(certFile);
    assert.strictEqual(cert.contextFor('a.test'), renewed);
    assert.strictEqual(errors.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lib/cert - a folder added later is loaded alone', async () => {
  if (WIN) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impress-cert-'));
  const folder = (name) => path.join(dir, 'cert', name);
  try {
    const host = createHost({ path: dir, console: { ...quiet, log() {} } });
    const cert = new Cert('cert', host);
    await cert.load();
    assert.strictEqual(cert.domains.size, 0);
    writeCert(folder('a'), ['a.test']);
    await cert.load(folder('a'));
    assert.notStrictEqual(cert.contextFor('a.test'), null);
    writeCert(folder('b'), ['b.test']);
    await cert.change(path.join(folder('b'), 'key.pem'));
    assert.notStrictEqual(cert.contextFor('b.test'), null);
    assert.notStrictEqual(cert.contextFor('a.test'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
