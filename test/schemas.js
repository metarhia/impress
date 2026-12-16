'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createHost, quiet } = require('./helpers/host.js');
const { Schemas } = require('../lib/schemas.js');

test('lib/schemas - a new directory extends the model', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-schemas-'));
  const nested = path.join(dir, 'schemas', 'nested');
  const root = path.join(dir, 'schemas', 'Root.js');
  try {
    const host = createHost({ path: dir, console: quiet });
    const schemas = new Schemas('schemas', host);
    await fsp.mkdir(path.join(dir, 'schemas'));
    await fsp.writeFile(root, `({ name: 'string' });\n`);
    await schemas.load();
    const { model } = schemas;
    assert.deepStrictEqual([...model.entities.keys()], ['Root']);

    await fsp.mkdir(nested);
    const added = path.join(nested, 'Added.js');
    await fsp.writeFile(added, `({ count: 'number' });\n`);
    await schemas.load(nested);
    assert.strictEqual(schemas.model, model);
    assert.deepStrictEqual([...model.entities.keys()], ['Root', 'Added']);
    assert.strictEqual(schemas.get('Added').check({ count: 1 }).valid, true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
