'use strict';

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const makeDir = async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-test-'));
  return fsp.realpath(dir);
};

// files: texts by their path in the directory
const writeFiles = async (dir, files) => {
  for (const name of Object.keys(files)) {
    const file = path.join(dir, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, files[name]);
  }
};

const removeDir = (dir) => fsp.rm(dir, { recursive: true, force: true });

module.exports = { makeDir, writeFiles, removeDir };
