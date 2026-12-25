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

const writeApp = async (files) => {
  const port = await app.reservePort();
  const dir = await app.writeApp({
    'config/server.js': toSection(app.httpGroup(port)),
    ...FILES,
    ...files,
  });
  return { dir, port };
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
    const { dir } = await writeApp({ 'domain/guard.js': source });
    const { code, output } = await app.runToExit(dir, 20000);
    assert.strictEqual(code, 1, output);
    assert.ok(!output.includes('Listen port'), output);
    assert.ok(!output.includes('App started'), output);
  });
}

// Packages that the application has installed for itself
const PACKAGE = '{ "version": "1.0.0", "main": "index.js" }';
const METAUTIL = JSON.stringify(require.resolve('metautil'));

const OLD_METACOM = {
  'node_modules/metacom/package.json': PACKAGE,
  'node_modules/metacom/index.js': `module.exports = {
    Server: class {},
    Listener: class {},
  };`,
};

const OTHER_METAUTIL = {
  'node_modules/metautil/package.json': PACKAGE,
  'node_modules/metautil/index.js': `module.exports = {
    ...require(${METAUTIL}),
    getSignature: () => ['of the application'],
  };`,
};

const COPIES = 'have two copies of';

test('startup app - an old Metacom of the application is named', async () => {
  const { dir } = await writeApp(OLD_METACOM);
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1, output);
  assert.ok(output.includes('Metacom needs endpoint sessions'), output);
  const copy = path.join(dir, 'node_modules', 'metacom');
  assert.ok(output.includes(`${COPIES} metacom: 1.0.0 in ${copy} and`), output);
  assert.ok(!output.includes('App started'), output);
});

test('startup app - discovery reads signatures by itself', async () => {
  const { dir, port } = await writeApp({
    ...OTHER_METAUTIL,
    'api/svc/add.js': `({
      access: 'public',
      method: async ({ a, b = 2 }) => a + b,
    })`,
    'api/svc/describe.js': `({
      access: 'public',
      method: async () => ({
        signature: metarhia.metautil.getSignature(() => {}),
        units: await application.introspect(['svc']),
      }),
    })`,
  });
  await app.useApp(dir, async ({ state }) => {
    const { signature, units } = await answer(port, 'svc/describe');
    // The copy of the application is in use, but not for clients
    assert.deepStrictEqual(signature, ['of the application']);
    assert.deepStrictEqual(units.svc.add, ['a', 'b']);
    // One line for the server, not one for each thread
    const output = app.plain(state.output);
    assert.strictEqual(output.split(COPIES).length, 2, output);
    const fix = `"overrides": { "metautil": "$metautil" }`;
    assert.ok(output.includes(fix), output);
  });
});

test('startup app - one start reports every broken file', async () => {
  const { dir } = await writeApp({
    'lib/one.js': `(() => { throw new Error('First cause'); })()`,
    'lib/two.js': `(() => { throw new Error('Second cause'); })()`,
    'domain/three.js': `(() => { throw new Error('Third cause'); })()`,
    'lib/boot/start.js': `async () => console.error('Hook has run')`,
  });
  const { code, output } = await app.runToExit(dir, 20000);
  assert.strictEqual(code, 1);
  for (const cause of ['First', 'Second', 'Third']) {
    assert.ok(output.includes(`${cause} cause`), output);
  }
  assert.ok(!output.includes('Hook has run'), output);
});

test('startup app - a broken method is absent, the rest works', async () => {
  const { dir, port } = await writeApp({
    'api/svc/broken.js': `({ access: 'public', method: async () => { } `,
    'api/svc.2/run.js': `({ access: 'public', method: } )`,
    'api/other/run.js': `({ access: 'public', method: async () => 'other' })`,
  });
  await app.useApp(dir, async (running) => {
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
  });
});
