'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { delay } = require('metautil');

const { makeDir, writeFiles, removeDir } = require('./helpers/files.js');
const { collectErrors, createHost } = require('./helpers/host.js');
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
  const dir = await makeDir();
  const { errors, console } = collectErrors();
  const place = new Place('lib', createHost({ path: dir, console }));
  const names = ['a.js', 'b.js', 'c.js'];
  try {
    await writeFiles(place.path, { 'a.js': '', 'b.js': '', 'c.js': '' });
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
    await removeDir(dir);
  }
});

test('place keeps the order of files that it reads at once', async () => {
  const dir = await makeDir();
  const { errors, console } = collectErrors();
  const place = new Place('lib', createHost({ path: dir, console }));
  const names = ['a.js', 'b.js', 'c.js', 'd/e.js', 'f.js', 'g.js'];
  const waits = { 'a.js': 40, 'b.js': 20, 'c.js': 1, 'f.js': 20, 'g.js': 1 };
  let running = 0;
  let most = 0;
  place.parallel = 2;
  place.read = async (file) => {
    const name = path.basename(file);
    most = Math.max(most, ++running);
    await delay(waits[name] ?? 0);
    running--;
    if (name === 'b.js' || name === 'g.js') throw new Error(`Broken ${name}`);
    return name;
  };
  const installed = [];
  place.install = (file, name) => installed.push(name);
  try {
    const files = names.map((name) => [name, '']);
    await writeFiles(place.path, Object.fromEntries(files));
    await assert.rejects(place.load(), /broken files: 2/);
    assert.deepStrictEqual(installed, ['a.js', 'c.js', 'e.js', 'f.js']);
    assert.strictEqual(errors.length, 2);
    assert.match(errors[0], /Broken b\.js/);
    assert.match(errors[1], /Broken g\.js/);
    assert.strictEqual(most, 2);
    assert.strictEqual(place.reads.size, 0);
  } finally {
    await removeDir(dir);
  }
});

test('place ignores settings of ESLint that the watcher reports', async () => {
  const dir = await makeDir();
  const { errors, console } = collectErrors();
  const place = new Place('lib', createHost({ path: dir, console }));
  const read = [];
  place.read = async (file) => void read.push(place.relative(file));
  const files = { 'a.js': '', '.eslintrc.js': '', '.eslint-rules/b.js': '' };
  try {
    await writeFiles(place.path, files);
    await place.load();
    assert.deepStrictEqual(read, ['a.js']);
    // A saved file and a new directory come the way of the watcher
    await place.change(path.join(place.path, '.eslintrc.js'));
    await place.load(path.join(place.path, '.eslint-rules'));
    // The watcher looks into such a directory too
    await place.change(path.join(place.path, '.eslint-rules', 'b.js'));
    assert.deepStrictEqual(read, ['a.js']);
    assert.deepStrictEqual(errors, []);
  } finally {
    await removeDir(dir);
  }
});

test('place logs a directory it can not read', async () => {
  const { errors, console } = collectErrors();
  const place = new Place('missing', createHost({ console }));
  place.change = assert.fail;
  assert.strictEqual(await place.scan(place.path), 1);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /ENOENT/);
});
