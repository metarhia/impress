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

  let cert = new Cert('cert', application, { ext: ['pem'] });
  await cert.load();
  assert.strictEqual(cert.files.size, 3);
  assert.strictEqual(cert.domains.size, 7);

  const selfPem = path.join(certPath, 'self.pem');
  const keyPem = path.join(certPath, 'key.pem');
  fs.copyFileSync(selfPem, keyPem);
  cert = new Cert('cert', application, { ext: ['pem'] });
  await cert.load();
  assert.strictEqual(cert.files.size, 3);
  assert.strictEqual(cert.domains.size, 0);
});

test('lib/cert - exact name wins over a wildcard', () => {
  const cert = new Cert('cert', application, { ext: ['pem'] });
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
  const files = (name) => [
    path.join(folder(name), 'cert.pem'),
    path.join(folder(name), 'key.pem'),
  ];
  const changes = (name, event) => files(name).map((file) => [file, event]);
  try {
    writeCert(folder('a'), ['a.test', 'shared.test']);
    writeCert(folder('b'), ['b.test', 'shared.test']);
    writeCert(folder('c'), ['c.test']);
    const host = createHost({ path: dir, console: { ...quiet, log() {} } });
    const cert = new Cert('cert', host, { ext: ['pem'] });
    await cert.load();
    const first = cert.contextFor('a.test');
    const second = cert.contextFor('b.test');
    assert.strictEqual(cert.contextFor('shared.test'), second);

    writeCert(folder('a'), ['new.test', 'shared.test']);
    await cert.before(changes('a', 'change'));
    assert.strictEqual(cert.contextFor('a.test'), null);
    assert.notStrictEqual(cert.contextFor('new.test'), null);
    assert.notStrictEqual(cert.contextFor('new.test'), first);
    assert.strictEqual(cert.contextFor('shared.test'), second);

    await cert.before(changes('b', 'delete'));
    assert.strictEqual(cert.contextFor('b.test'), null);
    const renewed = cert.contextFor('new.test');
    assert.strictEqual(cert.contextFor('shared.test'), renewed);

    await cert.before([[folder('c'), 'delete']]);
    assert.strictEqual(cert.contextFor('c.test'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
