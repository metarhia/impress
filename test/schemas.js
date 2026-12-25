'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { createHost, quiet } = require('./helpers/host.js');
const { Schemas } = require('../lib/schemas.js');

test('lib/schemas - a new directory extends the model', async () => {
  const dir = await makeDir();
  const nested = path.join(dir, 'schemas', 'nested');
  try {
    const host = createHost({ path: dir, console: quiet });
    const schemas = new Schemas('schemas', host);
    await writeFiles(dir, { 'schemas/Root.js': `({ name: 'string' });\n` });
    await schemas.load();
    const { model } = schemas;
    assert.deepStrictEqual([...model.entities.keys()], ['Root']);

    await writeFiles(nested, { 'Added.js': `({ count: 'number' });\n` });
    await schemas.load(nested);
    assert.strictEqual(schemas.model, model);
    assert.deepStrictEqual([...model.entities.keys()], ['Root', 'Added']);
    assert.strictEqual(schemas.get('Added').check({ count: 1 }).valid, true);
  } finally {
    await removeDir(dir);
  }
});
