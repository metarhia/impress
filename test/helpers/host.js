'use strict';

const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const quiet = { info() {}, warn() {}, error() {} };

// What lib/place.js and its subclasses need from the application
const createHost = (fields = {}) => ({
  path: ROOT,
  watcher: { watch() {} },
  absolute(relative) {
    return path.join(this.path, relative);
  },
  ...fields,
});

module.exports = { quiet, createHost };
