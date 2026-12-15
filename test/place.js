'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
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
