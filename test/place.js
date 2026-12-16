'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Place } = require('../lib/place.js');

test('place watches each directory and loads nested files once', async () => {
  const watched = [];
  const files = [];
  const place = new Place('lib', {
    absolute: (name) => path.join(__dirname, name),
    watcher: { watch: (dir) => watched.push(dir) },
    console: { error: assert.fail },
  });
  place.change = async (file) => files.push(place.relative(file));
  await place.load();
  const nested = path.join('example', 'storage', 'set.js');
  assert.ok(watched.includes(place.path));
  assert.ok(watched.includes(path.join(place.path, 'example', 'storage')));
  assert.ok(files.includes('utils.js'));
  assert.ok(files.includes(nested));
  assert.strictEqual(files.length, new Set(files).size);
});

test('place loads the other files when one of them fails', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-place-'));
  const errors = [];
  const place = new Place('lib', {
    absolute: (name) => path.join(dir, name),
    watcher: { watch: () => {} },
    console: { error: (text) => errors.push(text) },
  });
  const names = ['a.js', 'b.js', 'c.js'];
  try {
    await fsp.mkdir(place.path);
    for (const name of names) {
      await fsp.writeFile(path.join(place.path, name), '');
    }
    // The first file read fails, whichever it is
    const files = [];
    let failed = '';
    place.change = async (file) => {
      const relative = place.relative(file);
      if (failed) return void files.push(relative);
      failed = relative;
      throw new Error(`Broken ${relative}`);
    };
    await assert.rejects(place.load(), /Can not load lib/);
    const others = names.filter((name) => name !== failed);
    assert.deepStrictEqual(files.toSorted(), others);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes(`Broken ${failed}`), errors[0]);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('place logs a directory it can not read', async () => {
  const errors = [];
  const place = new Place('missing', {
    absolute: (name) => path.join(__dirname, name),
    watcher: { watch: () => {} },
    console: { error: (text) => errors.push(text) },
  });
  place.change = assert.fail;
  assert.strictEqual(await place.scan(place.path), 1);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /ENOENT/);
});
