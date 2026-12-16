'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const path = require('node:path');

const app = require('./helpers/app.js');
const { toSection } = require('./helpers/section.js');
const { call } = require('./helpers/services-harness.js');

const GUARD = `application.setGuard(() => new Error('Denied', { code: 403 }))`;

const FILES = {
  'api/svc/run.js': `({ access: 'public', method: async () => 'first' })`,
};

const spawn = async (files) => {
  const port = await app.reservePort();
  const api = { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] };
  const server = toSection({ api });
  const dir = await app.writeApp({
    'config/server.js': server,
    ...FILES,
    ...files,
  });
  return { dir, port, running: app.spawnApp(dir) };
};

const answer = async (port, method) => {
  const { status, text } = await call(port, method);
  return status === 200 ? JSON.parse(text).result : status;
};

const BROKEN = [
  ['a syntax error', `({ start: async () => { ${GUARD}; }, broken: })`],
  [
    'a file missing while it loads',
    `({ key: node.fs.readFileSync('/none'), start: async () => ${GUARD} })`,
  ],
  ['a start hook that is not async', `({ start() { ${GUARD}; } })`],
];

for (const [name, source] of BROKEN) {
  test(`startup app - ${name} stops the start`, async () => {
    const { dir, running } = await spawn({ 'domain/guard.js': source });
    try {
      const code = await app.exited(running, 20000);
      const output = app.plain(running.state.output);
      assert.strictEqual(code, 1, output);
      assert.ok(!output.includes('Listen port'), output);
      assert.ok(!output.includes('App started'), output);
    } finally {
      await app.removeApp(dir);
    }
  });
}

test('startup app - one start reports every broken file', async () => {
  const { dir, running } = await spawn({
    'lib/one.js': `(() => { throw new Error('First cause'); })()`,
    'lib/two.js': `(() => { throw new Error('Second cause'); })()`,
    'domain/three.js': `(() => { throw new Error('Third cause'); })()`,
    'lib/boot/start.js': `async () => console.error('Hook has run')`,
  });
  try {
    assert.strictEqual(await app.exited(running, 20000), 1);
    const output = app.plain(running.state.output);
    for (const cause of ['First', 'Second', 'Third']) {
      assert.ok(output.includes(`${cause} cause`), output);
    }
    assert.ok(!output.includes('Hook has run'), output);
  } finally {
    await app.removeApp(dir);
  }
});

test('startup app - a broken method is absent, the rest works', async () => {
  const { dir, port, running } = await spawn({
    'api/svc/broken.js': `({ access: 'public', method: async () => { } `,
    'api/svc.2/run.js': `({ access: 'public', method: } )`,
    'api/other/run.js': `({ access: 'public', method: async () => 'other' })`,
  });
  try {
    await app.started(running);
    assert.strictEqual(await answer(port, 'other/run'), 'other');
    assert.strictEqual(await answer(port, 'svc.1/run'), 'first');
    // Version 2 is broken and does not fall back to version 1
    assert.strictEqual(await answer(port, 'svc/run'), 404);
    const file = path.join(dir, 'api', 'svc.2', 'run.js');
    const next = `({ access: 'public', method: async () => 'second' })`;
    await fsp.writeFile(file, next);
    const isFixed = async () => {
      const reply = await answer(port, 'svc/run');
      return reply === 'second';
    };
    assert.ok(await app.until(isFixed, 10000));
    // A broken change is logged and keeps the last valid method
    await fsp.writeFile(file, '({ broken: ');
    const isLogged = () => running.state.output.split('SyntaxError').length > 3;
    assert.ok(await app.until(isLogged, 10000), running.state.output);
    assert.strictEqual(await answer(port, 'svc/run'), 'second');
  } finally {
    await app.stopApp(running);
    await app.removeApp(dir);
  }
});
