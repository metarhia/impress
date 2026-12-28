'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { createHost, quiet } = require('./helpers/host.js');
const { Schemas } = require('../lib/schemas.js');

test('lib/schemas - only files of the directory itself count', async () => {
  const dir = await makeDir();
  const root = path.join(dir, 'schemas');
  const nested = path.join(root, 'nested');
  const added = path.join(nested, 'Added.js');
  try {
    const host = createHost({ path: dir, console: quiet });
    const schemas = new Schemas('schemas', host);
    const names = () => [...schemas.model.entities.keys()];
    await writeFiles(root, {
      'Root.js': `({ name: 'string' });\n`,
      'nested/Added.js': `({ count: 'number' });\n`,
      'nested/Root.js': `({ count: 'number' });\n`,
    });
    await schemas.load();
    const { model } = schemas;
    assert.deepStrictEqual(names(), ['Root']);

    // As the watcher reports a new directory, a change and a removal
    await schemas.load(nested);
    await schemas.change(added);
    await schemas.change(path.join(nested, 'Root.js'));
    schemas.delete(path.join(nested, 'Root.js'));
    schemas.delete(nested);
    assert.strictEqual(schemas.model, model);
    assert.deepStrictEqual(names(), ['Root']);
    assert.strictEqual(schemas.get('Root').check({ name: 'a' }).valid, true);

    await writeFiles(root, { 'Next.js': `({ count: 'number' });\n` });
    await schemas.change(path.join(root, 'Next.js'));
    assert.deepStrictEqual(names(), ['Root', 'Next']);
    schemas.delete(path.join(root, 'Next.js'));
    assert.deepStrictEqual(names(), ['Root']);
  } finally {
    await removeDir(dir);
  }
});
